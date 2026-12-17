import { Store } from "../src/store.js";
import { openScheduler } from "../src/schedule/schedules.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  listenRestart,
  requestRestart,
  RestartBusy,
  RestartUnknown,
} from "../src/restart.js";
import { TSX, withDir } from "./helpers.js";

test("restart targets only the matching run and validates before reloading", async () => {
  await withDir("fio-restart-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const data = join(dir, "data");
    const save = (name: string, extra: unknown[] = []) =>
      writeFileSync(
        file,
        JSON.stringify({
          bots: [
            {
              name,
              channel: { type: "console" },
              agent: { command: "unused" },
            },
            ...extra,
          ],
        }),
      );
    save("first");
    await assert.rejects(requestRestart(file, data));
    const child = spawn(
      process.execPath,
      [
        "--import",
        TSX,
        fileURLToPath(new URL("../src/main.ts", import.meta.url)),
        "run",
      ],
      { cwd: dir, env: { HOME: dir, PATH: process.env.PATH } },
    );
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    try {
      const socket = join(data, ".restart", "run.sock");
      for (
        let i = 0;
        i < 200 && !existsSync(socket) && child.exitCode === null;
        i++
      )
        await delay(25);
      assert.ok(existsSync(socket), output);
      assert.equal(statSync(join(data, ".restart")).mode & 0o777, 0o700);
      save("second");
      await assert.rejects(requestRestart(join(dir, "other.yaml"), data));
      assert.ok(!existsSync(join(data, "bots", "second")));
      writeFileSync(file, "bots: [");
      await assert.rejects(requestRestart(file, data));
      save("second");
      // Setup restarts only after applying changes; request the reload directly.
      await requestRestart(file, data);
      assert.ok(existsSync(join(data, "bots", "second", "workspace")), output);
      const invalid = { name: "invalid", channel: { type: "unknown" } };
      const missing = {
        name: "missing",
        channel: { type: "telegram", token_env: "MISSING_TOKEN" },
        agent: { command: "unused" },
      };
      save("healthy", [invalid, missing]);
      await requestRestart(file, data);
      assert.ok(existsSync(join(data, "bots", "healthy", "workspace")), output);
      assert.ok(!existsSync(join(data, "bots", "invalid")), output);
      assert.ok(!existsSync(join(data, "bots", "missing")), output);
      writeFileSync(file, JSON.stringify({ bots: [invalid, missing] }));
      await requestRestart(file, data);
      save("recovered");
      await requestRestart(file, data);
      assert.ok(
        existsSync(join(data, "bots", "recovered", "workspace")),
        output,
      );
    } finally {
      child.stdin.end();
      assert.equal((await closed)[0], 0, output);
    }
    assert.match(output, /\[invalid\] skipped: .*channel\.type/);
    assert.match(output, /\[missing\] skipped: MISSING_TOKEN is not set/);
    await assert.rejects(requestRestart(file, data));
  });
});

test("fio run reports gateway readiness independently and stays reloadable", async () => {
  await withDir("fio-readiness-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const data = join(dir, "data");
    const snapshot = join(data, "readiness.json");
    const telegram = {
      name: "tg",
      channel: { type: "telegram", token_env: "TG_TOKEN" },
      agent: { command: "unused" },
    };
    const whatsapp = {
      name: "wa",
      channel: { type: "whatsapp_agent", token_env: "WA_TOKEN" },
      agent: { command: "unused" },
    };
    const headless = {
      name: "headless",
      teams: ["ops"],
      agent: { command: "unused" },
    };
    const save = (bots: object[]) =>
      writeFileSync(file, JSON.stringify({ bots }));
    save([
      {
        name: "console",
        channel: { type: "console" },
        agent: { command: "unused" },
      },
    ]);
    const mockFetch = `
      globalThis.fetch = async (url) => {
        if (String(url).includes("api.telegram.org")) {
          if (String(url).endsWith("/getUpdates"))
            await new Promise(resolve => setTimeout(resolve, 30));
          return Response.json({ok: true, result: []});
        }
        return Response.json({error: {code: 190}}, {status: 401});
      };
    `;
    const child = spawn(
      process.execPath,
      [
        "--import",
        TSX,
        "--import",
        `data:text/javascript,${encodeURIComponent(mockFetch)}`,
        fileURLToPath(new URL("../src/main.ts", import.meta.url)),
        "run",
      ],
      {
        cwd: dir,
        env: {
          HOME: dir,
          PATH: process.env.PATH,
          TG_TOKEN: "1:fake",
          WA_TOKEN: "fake-key",
        },
      },
    );
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const read = () => JSON.parse(readFileSync(snapshot, "utf8"));
    const until = async (condition: () => boolean) => {
      for (let i = 0; i < 200 && child.exitCode === null; i++) {
        if (condition()) return;
        await delay(25);
      }
      assert.fail(output);
    };
    try {
      await until(() => existsSync(snapshot));
      assert.deepEqual(read(), { pid: child.pid, gateways: {} });
      save([telegram, whatsapp, headless]);
      await requestRestart(file, data);
      await until(
        () =>
          read().gateways.tg?.status === "ready" &&
          read().gateways.wa?.status === "stopped" &&
          output.includes("[headless] started"),
      );
      assert.equal(read().gateways.tg.gateway, "telegram");
      assert.equal(read().gateways.wa.reason, "API key rejected");
      assert.equal(read().gateways.headless, undefined);
      assert.doesNotMatch(readFileSync(snapshot, "utf8"), /1:fake|fake-key/);
      save([{ ...telegram, enabled: false }]);
      await requestRestart(file, data);
      assert.deepEqual(read().gateways, {});
    } finally {
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0, output);
    }
  });
});

test("fio run with only a gateway-less bot stays up and rolls back a bad soul on reload", async () => {
  await withDir("fio-headless-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const data = join(dir, "data");
    const snapshot = join(data, "readiness.json");
    const soulDir = join(data, "souls");
    mkdirSync(soulDir, { recursive: true });
    writeFileSync(join(soulDir, "operator.md"), "A local operator persona.");
    const save = (soul: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          bots: [
            {
              name: "headless",
              teams: ["ops"],
              soul,
              agent: { command: "unused" },
            },
          ],
        }),
      );
    save("operator");
    const args = [
      "--import",
      TSX,
      fileURLToPath(new URL("../src/main.ts", import.meta.url)),
    ];
    const env = { HOME: dir, PATH: process.env.PATH };
    const child = spawn(process.execPath, [...args, "run"], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    try {
      for (
        let i = 0;
        (!existsSync(snapshot) ||
          !output.includes("[headless] started") ||
          !output.includes("No workspace instruction files")) &&
        child.exitCode === null &&
        i < 200;
        i++
      )
        await delay(25);
      assert.ok(existsSync(snapshot), output);
      assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), {
        pid: child.pid,
        gateways: {},
      });
      assert.match(output, /No workspace instruction files/);
      assert.match(output, /\[headless\] started/);
      assert.doesNotMatch(output, /fio console/);
      save("absent");
      await assert.rejects(requestRestart(file, data), /Restart rejected/);
      assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")).gateways, {});
      save("operator");
      await requestRestart(file, data);
      assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")).gateways, {});
    } finally {
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0, output);
    }

    const chat = spawnSync(
      process.execPath,
      [...args, "chat", "--bot", "headless"],
      {
        cwd: dir,
        env,
        input: "/help\n",
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(chat.status, 0, chat.stderr);
    assert.match(chat.stdout, /fio console/);
    assert.match(chat.stdout, /\/stop/);

    const whatsapp = spawnSync(
      process.execPath,
      [...args, "check-whatsapp", "--bot", "headless"],
      {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(whatsapp.status, 1, whatsapp.stderr);
    assert.match(whatsapp.stderr, /headless is not a whatsapp_agent bot/);
  });
});

test("restart rejects overlapping requests, bad keys and a competing listener", async () => {
  await withDir("fio-lock-", async (dir) => {
    const file = join(dir, "fio.yaml");
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let count = 0;
    const server = await listenRestart(file, dir, async () => {
      count++;
      entered();
      await wait;
    });
    try {
      await assert.rejects(listenRestart(file, dir, async () => {}));
      const first = requestRestart(file, dir);
      await ready;
      await assert.rejects(requestRestart(file, dir));
      release();
      await first;
      writeFileSync(join(dir, ".restart", "key"), Buffer.alloc(32));
      await assert.rejects(requestRestart(file, dir));
      assert.equal(count, 1);
    } finally {
      release();
      server.close();
    }
  });
});

test("console reload drains, handles startup rollback and accepts later changes without socket transport", async () => {
  await withDir("fio-reload-", async (dir) => {
    const run = new URL("../src/main.ts", import.meta.url).href;
    const config = new URL("../src/config.ts", import.meta.url).href;
    const script = `
 import {run} from "${run}";
 import {loadConfig} from "${config}";
 import {writeFileSync} from "node:fs";
 import assert from "node:assert/strict";
 const file=process.cwd()+"/fio.yaml";
 const save=(name,cwd=name,enabled=true)=>writeFileSync(file,JSON.stringify({bots:[{name,enabled,channel:{type:"console"},agent:{command:"unused",cwd}}]}));
 save("first");
 const logs=[];
 console.log=line=>logs.push(line);
 let restart, parked=false;
 const config=loadConfig(file);
 await run(config,config.bots,file,async(_path,_dir,reload)=>{restart=reload;return {close(){},ref(){parked=true},unref(){parked=false}};});
 writeFileSync(file,"bots: [");
 await assert.rejects(restart);
 process.env.FIO_DATA_DIR="different";
 save("wrong-data-dir");
 await assert.rejects(restart,/Changed data directory/);
 delete process.env.FIO_DATA_DIR;
 writeFileSync("blocked","file");
 save("broken","blocked");
 await assert.rejects(restart);
 save("disabled","disabled",false);
 await restart();
 assert.ok(parked);
 save("second");
 await restart();
 assert.ok(!parked);
 assert.equal(logs.filter(line=>line.includes("[first] started")).length,2);
 assert.ok(logs.some(line=>line.includes("[second] started")));
 writeFileSync("verified","ok");
 `;
    const child = spawnSync(
      process.execPath,
      ["--import", TSX, "--input-type=module", "-e", script],
      {
        cwd: dir,
        env: { HOME: dir, PATH: process.env.PATH },
        input: "",
        encoding: "utf8",
        timeout: 10000,
      },
    );
    const output = child.stdout + child.stderr;
    assert.equal(child.status, 0, output);
    assert.ok(existsSync(join(dir, "verified")));
  });
});

test("a restart lost after dispatch is unknown; a failure reply is not", async () => {
  await withDir("fio-unknown-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const failing = await listenRestart(file, dir, async () => {
      throw new Error("reload failed");
    });
    try {
      await assert.rejects(requestRestart(file, dir), (error) => {
        assert.ok(!(error instanceof RestartUnknown));
        return true;
      });
    } finally {
      failing.close();
    }
    // A server that receives the request, then drops the connection.
    const { createServer } = await import("node:http");
    const { unlinkSync } = await import("node:fs");
    const socket = join(dir, ".restart", "run.sock");
    if (existsSync(socket)) unlinkSync(socket);
    const dropping = createServer((req) => req.socket.destroy());
    dropping.listen(socket);
    await once(dropping, "listening");
    try {
      await assert.rejects(requestRestart(file, dir), RestartUnknown);
    } finally {
      dropping.close();
    }
  });
});

test("restart rejects shared directories and unsafe authentication files", async () => {
  await withDir("fio-private-", async (dir) => {
    const { mkdirSync, symlinkSync, chmodSync } = await import("node:fs");
    const path = join(dir, ".restart");
    const file = join(dir, "fio.yaml");
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o755);
    await assert.rejects(requestRestart(file, dir), /owner-only/);
    chmodSync(path, 0o700);
    symlinkSync("absent", join(path, "key"));
    await assert.rejects(requestRestart(file, dir), /authentication/);
  });
});

test("concurrent in-process and socket restarts return 409 as RestartBusy (RestartUnknown)", async () => {
  await withDir("fio-busy-status-", async (dir) => {
    const file = join(dir, "fio.yaml");
    let busy = true;
    const server = await listenRestart(file, dir, async () => {
      if (busy) throw new RestartBusy("Restart already running.");
    });
    try {
      await assert.rejects(requestRestart(file, dir), (error) => {
        assert.ok(error instanceof RestartBusy);
        assert.ok(error instanceof RestartUnknown);
        assert.match(error.message, /already running/i);
        return true;
      });
      busy = false;
      await requestRestart(file, dir);
    } finally {
      server.close();
    }
  });
  await withDir("fio-concurrent-restart-", async (dir) => {
    const run = new URL("../src/main.ts", import.meta.url).href;
    const config = new URL("../src/config.ts", import.meta.url).href;
    const restart = new URL("../src/restart.ts", import.meta.url).href;
    const consoleChannel = new URL(
      "../src/channels/console.ts",
      import.meta.url,
    ).href;
    const script = `
 import {run} from "${run}";
 import {loadConfig} from "${config}";
 import {listenRestart, requestRestart, RestartBusy, RestartUnknown} from "${restart}";
 import {ConsoleChannel} from "${consoleChannel}";
 import {writeFileSync} from "node:fs";
 import assert from "node:assert/strict";
 const file=process.cwd()+"/fio.yaml";
 const save=(name)=>writeFileSync(file,JSON.stringify({bots:[{name,channel:{type:"console"},agent:{command:"unused",cwd:name}}]}));
 save("first");
 const errors=[];
 console.error=(...args)=>errors.push(args.join(" "));
 const logs=[];
 console.log=(...args)=>logs.push(args.join(" "));
 let inProcess;
 let control;
 let entered=()=>{};
 let release=()=>{};
 let gate=Promise.resolve();
 let arm=false;
 const armPause=()=>{
   let onEnter;
   const inFlight=new Promise((resolve)=>{onEnter=resolve;});
   gate=new Promise((resolve)=>{release=resolve;});
   entered=onEnter;
   arm=true;
   return inFlight;
 };
 const originalStop=ConsoleChannel.prototype.stop;
 ConsoleChannel.prototype.stop=async function(){
   if(arm){
     arm=false;
     entered();
     await gate;
   }
   return originalStop.call(this);
 };
 const cfg=loadConfig(file);
 await run(cfg,cfg.bots,file,async(path,dataDir,reload)=>{
   inProcess=reload;
   control=await listenRestart(path,dataDir,reload);
   return control;
 });
 let first;
 let second;
 try {
   const firstInFlight=armPause();
   first=inProcess();
   await firstInFlight;
   await assert.rejects(inProcess(),(error)=>{
     assert.ok(error instanceof RestartBusy,String(error));
     assert.ok(error instanceof RestartUnknown,String(error));
     return true;
   });
   await assert.rejects(requestRestart(file,cfg.dataDir),(error)=>{
     assert.ok(error instanceof RestartBusy,String(error));
     assert.ok(error instanceof RestartUnknown,String(error));
     assert.match(error.message,/already running/i);
     return true;
   });
   assert.equal(errors.length,0,errors.join("\\n"));
   release();
   await first;
   save("second");
   const secondInFlight=armPause();
   second=requestRestart(file,cfg.dataDir);
   await secondInFlight;
   await assert.rejects(inProcess(),(error)=>{
     assert.ok(error instanceof RestartBusy,String(error));
     assert.ok(error instanceof RestartUnknown,String(error));
     return true;
   });
   assert.equal(errors.length,0,errors.join("\\n"));
   release();
   await second;
   assert.ok(logs.some((line)=>line.includes("[second] started")));
   writeFileSync("verified","ok");
 } finally {
   release();
   await first?.catch(()=>undefined);
   await second?.catch(()=>undefined);
   control?.close();
 }
 `;
    const child = spawnSync(
      process.execPath,
      ["--import", TSX, "--input-type=module", "-e", script],
      {
        cwd: dir,
        env: { HOME: dir, PATH: process.env.PATH },
        input: "",
        encoding: "utf8",
        timeout: 10000,
      },
    );
    const output = child.stdout + child.stderr;
    assert.equal(child.status, 0, output);
    assert.ok(existsSync(join(dir, "verified")));
  });
});

test("scheduler ownership conflict gives safe guidance to a second run", async () =>
  withDir("fio-lock-", async (dir) => {
    mkdirSync(join(dir, "data"));
    const store = new Store(join(dir, "data/fio.sqlite"));
    const release = openScheduler(store, "teste");
    try {
      writeFileSync(
        join(dir, "fio.yaml"),
        JSON.stringify({
          bots: [
            {
              name: "teste",
              channel: {
                type: "telegram",
                token_env: "BOT_TEST",
                allowed_user_ids: [42],
              },
              agent: { command: "unused" },
            },
          ],
        }),
      );
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "data:text/javascript,globalThis.fetch=async()=>{throw Error()}",
          "--no-warnings",
          "--import",
          TSX,
          fileURLToPath(new URL("../src/main.ts", import.meta.url)),
          "run",
        ],
        {
          cwd: dir,
          env: { HOME: dir, PATH: process.env.PATH, BOT_TEST: "123:synthetic" },
          encoding: "utf8",
          timeout: 5000,
        },
      );
      assert.equal(child.status, 1);
      const log = child.stdout + child.stderr;
      assert.match(log, /No bot started/);
      assert.doesNotMatch(log, /synthetic|SQLITE_BUSY|database is locked/);
      assert.match(log, /Telegram scheduler.*another fio run/);
    } finally {
      release();
      store.close();
    }
  }));

test("fio run with only headless bots stays alive when restart socket fails", async () =>
  withDir("fio-headless-nosock-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        bots: [
          {
            name: "headless",
            teams: ["ops"],
            agent: { command: "unused" },
          },
        ],
      }),
    );
    // Occupy the restart socket so fio run's listenRestart fails.
    const blocker = await listenRestart(file, data, async () => {});
    const child = spawn(
      process.execPath,
      [
        "--import",
        TSX,
        fileURLToPath(new URL("../src/main.ts", import.meta.url)),
        "run",
      ],
      {
        cwd: dir,
        env: { HOME: dir, PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    try {
      for (let i = 0; i < 200 && child.exitCode === null; i++) {
        if (
          output.includes("[headless] started (none channel).") &&
          output.includes("Setup restart unavailable.")
        )
          break;
        await delay(25);
      }
      assert.match(output, /\[headless\] started \(none channel\)\./);
      assert.match(output, /Setup restart unavailable\./);
      await delay(250);
      assert.equal(child.exitCode, null, output);
    } finally {
      blocker.close();
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0, output);
    }
  }));
