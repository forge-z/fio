import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseDocument, type YAMLMap } from "yaml";
import { fakeBot, harness, readAgentLog, T0, withDir } from "./helpers.js";
import { listenRestart } from "../src/restart.js";
import { createSchedule, scheduleHistory } from "../src/schedule/schedules.js";
import { inspectConfig, loadConfig, parseConfig } from "../src/config.js";
import { runtimeServers, McpCredentialError } from "../src/agents/mcp.js";
import { SessionSetupError } from "../src/agents/options.js";
import { checkMcpServers } from "../src/agents/mcp-health.js";
import { mcpMenu } from "../src/mcp-wizard.js";
import { newRef } from "../src/secrets.js";
import { EXECUTOR_MCP_URL } from "../src/mcp-oauth.js";
import {
  EXECUTOR_CLOUD_HOST,
  executorInstallBinary,
  executorProfileDir,
  executorProfileRoot,
  installExecutorCli,
  markSignedIn,
  type ExecutorRun,
} from "../src/executor-cli.js";

const VERSION = "2.0.0-beta.90";

// Synthetic Executor CLI: `login` prints a device code and exits, `whoami`
// prints JSON for its --host, and `mcp` answers JSON-RPC over stdio. Every
// invocation records its environment into $HOME/spawn-env.json.
const FAKE_EXECUTOR = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const arg = process.argv[2];
if (process.env.HOME) {
  fs.mkdirSync(process.env.HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, "spawn-env.json"), JSON.stringify(process.env));
}
const hostFlag = process.argv.indexOf("--host");
const host = hostFlag < 0 ? process.env.EXECUTOR_HOST : process.argv[hostFlag + 1];
if (arg === "login") {
  console.log("Open " + host + "/device and enter code FIO-TEST-00");
  process.exit(0);
}
if (arg === "whoami") {
  const connection = process.env.FAKE_CONNECTION || "work";
  const body = process.env.FAKE_WHOAMI
    ? process.env.FAKE_WHOAMI
    : JSON.stringify({ host, access: { kind: "connection", name: connection, apps: 2 } });
  console.log(body);
  process.exit(0);
}
if (arg === "--version") {
  console.log("executor v${VERSION}");
  process.exit(0);
}
if (arg === "mcp") {
  const rl = require("node:readline").createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id === undefined) return;
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
    if (m.method === "initialize")
      reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
    else if (m.method === "tools/list")
      reply({ tools: [{ name: "local.echo", description: "echo", inputSchema: { type: "object" } }] });
    else if (m.method === "tools/call")
      reply({ content: [{ type: "text", text: "ok:" + (m.params?.name || "") }] });
    else reply({});
  });
  setInterval(() => {}, 60000);
}
`;

function fakeExecutor(dir: string) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "executor");
  writeFileSync(file, FAKE_EXECUTOR, { mode: 0o700 });
  return { bin, file };
}

type MenuOptions = NonNullable<Parameters<typeof mcpMenu>[3]>;

interface MenuFixture {
  doc: ReturnType<typeof parseDocument>;
  logs: string[];
  calls: {
    command: string;
    args: string[];
    env: Record<string, string>;
    interactive?: boolean;
  }[];
  run: (options: MenuOptions, ...lines: string[]) => Promise<"back">;
  menuDoc: (yaml: string) => void;
  whoami: (body: unknown) => void;
}

function menu(
  t: TestContext,
  yaml = "name: demo\nmcp_servers: []\n",
): MenuFixture {
  const doc = parseDocument(yaml);
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const calls: MenuFixture["calls"] = [];
  let whoamiBody: unknown = {
    access: { kind: "connection", name: "work", apps: 2 },
  };
  const runCli: ExecutorRun = (command, args, options) => {
    calls.push({ command, args, ...options });
    if (args[0] === "whoami") {
      const at = args.indexOf("--host");
      const body =
        typeof whoamiBody === "string"
          ? whoamiBody
          : JSON.stringify({ host: args[at + 1], ...(whoamiBody as object) });
      return { status: 0, stdout: body, stderr: "" };
    }
    if (args[0] === "--version")
      return { status: 0, stdout: `executor v${VERSION}\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  async function run(options: MenuOptions, ...lines: string[]) {
    const result = await mcpMenu(
      {
        ask: async (label) => {
          const line = lines.shift();
          assert.notEqual(line, undefined, label);
          return line!;
        },
        read: async () => {
          throw new Error("Executor CLI must not read credentials.");
        },
      },
      doc.contents as YAMLMap,
      new Map(),
      { run: runCli, ...options },
      "demo",
    );
    assert.deepEqual(lines, []);
    return result;
  }
  return {
    doc,
    logs,
    calls,
    run,
    whoami: (body) => (whoamiBody = body),
    menuDoc: (next) => {
      const parsed = parseDocument(next);
      (doc.contents as YAMLMap).set("mcp_servers", parsed.get("mcp_servers"));
    },
  };
}

// Build a real POSIX tar.gz with the system tar binary, including a path
// longer than 100 bytes to exercise long-name handling.
function realTarGz(dir: string) {
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "package"), { recursive: true });
  writeFileSync(join(tree, "package", "executor"), FAKE_EXECUTOR, {
    mode: 0o700,
  });
  const long = "x".repeat(120);
  writeFileSync(join(tree, "package", long), "payload", { mode: 0o600 });
  const file = join(dir, `executor-${VERSION}-linux-x64.tgz`);
  const result = spawnSync("tar", ["-czf", file, "-C", tree, "package"]);
  assert.equal(result.status, 0, result.stderr?.toString());
  return readFileSync(file);
}

// `sum` is the bytes the release's SHA256SUMS signs; `bytes` is what the
// archive URL actually serves (defaults to the same bytes).
function installFakes(version = VERSION, sum?: Buffer, bytes = sum) {
  const file = `executor-${version}-linux-x64.tgz`;
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (url) => {
    const text = String(url);
    requests.push(text);
    if (text.endsWith("dist-tags"))
      return Response.json({ beta: version, latest: "1.6.11" });
    if (text.endsWith("SHA256SUMS"))
      return new Response(
        `${createHash("sha256").update(sum!).digest("hex")}  ./${file}\n`,
      );
    return new Response(new Uint8Array(bytes!));
  };
  return { fetchImpl, requests };
}

test("Executor CLI provider adds a verified named connection and signs in against the explicit cloud host", async (t) =>
  withDir("fio-excli-", async (dir) => {
    const { doc, run, calls } = menu(t);
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    await run({ dataDir, env: { PATH: bin } }, "3", "work", "y", "s");
    const [server] = doc.toJS().mcp_servers;
    assert.equal(server.name, "executor-work");
    assert.equal(server.type, "executor");
    assert.equal(server.connection, "work");
    assert.match(server.profile, /^[a-f0-9]{18}$/);
    const profile = executorProfileDir(dataDir, "demo", "work", server.profile);
    const marker = JSON.parse(
      readFileSync(join(profile, "fio-signin.json"), "utf8"),
    );
    assert.equal(marker.host, EXECUTOR_CLOUD_HOST);
    assert.equal(marker.connection, "work");
    assert.equal(marker.access, undefined);
    assert.deepEqual(
      calls.map((c) => c.args[0]),
      ["login", "whoami"],
    );
    assert.deepEqual(calls[0].args, ["login", "--host", EXECUTOR_CLOUD_HOST]);
    assert.deepEqual(calls[1].args, ["whoami", "--host", EXECUTOR_CLOUD_HOST]);
    assert.equal(calls[0].env.HOME, profile);
    assert.equal(calls[0].env.EXECUTOR_HOST, EXECUTOR_CLOUD_HOST);
    assert.equal(calls[0].env.EXECUTOR_API_KEY, "");
    assert.equal(statMode(profile), 0o700);
    assert.doesNotMatch(doc.toString(), /bearer_env|headers_env|token/i);
  }));

function statMode(path: string) {
  return statSync(path).mode & 0o777;
}

test("whoami must prove the exact named connection; all/missing/malformed/mismatch are rejected and nothing is kept", async (t) =>
  withDir("fio-exverify-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    for (const [label, body] of [
      ["all-grant", { access: { kind: "all", apps: 4 } }],
      ["missing-access", {}],
      ["malformed", "not json at all"],
      [
        "wrong-name",
        { access: { kind: "connection", name: "other", apps: 1 } },
      ],
      ["tools-grant", { access: { kind: "tools", apps: 1 } }],
      [
        "wrong-host",
        {
          host: "https://evil.example",
          access: { kind: "connection", name: "work" },
        },
      ],
    ] as const) {
      const { doc, logs, run, whoami } = menu(t);
      whoami(body);
      await run({ dataDir, env: { PATH: bin } }, "3", "work", "y", "n", "s");
      const server = doc.toJS().mcp_servers[0];
      assert.equal(server.type, "executor", label);
      assert.equal(server.profile, undefined, label);
      assert.ok(
        !existsSync(
          join(executorProfileRoot(dataDir, "demo", "work"), "fio-signin.json"),
        ),
        label,
      );
      assert.ok(
        logs.some((line) => /did not complete|match/i.test(line)),
        label,
      );
    }
  }));

test("a failed or mismatched re-login keeps the working profile and its id", async (t) =>
  withDir("fio-exrelog-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    // An already working connection with a saved profile id.
    const oldId = "a1b2c3d4e5f60708";
    const oldProfile = executorProfileDir(dataDir, "demo", "work", oldId);
    markSignedIn(oldProfile, "work");
    const { doc, logs, run, whoami } = menu(
      t,
      `name: demo
mcp_servers:
  - { name: executor-work, type: executor, connection: work, profile: ${oldId} }
`,
    );
    whoami({ access: { kind: "connection", name: "other", apps: 1 } });
    await run({ dataDir, env: { PATH: bin } }, "3", "work", "y", "n", "s");
    const server = doc.toJS().mcp_servers[0];
    assert.equal(server.profile, oldId);
    assert.ok(
      existsSync(join(oldProfile, "fio-signin.json")),
      "active credentials stay untouched",
    );
    assert.ok(logs.some((line) => /other/.test(line)));
  }));

test("the Executor CLI connection is required, validated, name-length checked and per-bot isolated", async (t) =>
  withDir("fio-exname-", async (dir) => {
    const { doc, logs, run } = menu(t);
    const { bin } = fakeExecutor(dir);
    const options = { dataDir: join(dir, "data"), env: { PATH: bin } };
    await run(options, "3", "bad connection", "3", "x".repeat(56), "b");
    assert.deepEqual(doc.toJS().mcp_servers, []);
    assert.ok(logs.some((line) => /letters, digits, dots/.test(line)));
    assert.ok(logs.some((line) => /shorter connection/i.test(line)));
    await run(options, "3", "personal", "n", "3", "work", "n", "s");
    const servers = doc.toJS().mcp_servers;
    assert.deepEqual(
      servers.map((s: { name: string }) => s.name),
      ["executor-personal", "executor-work"],
    );
    assert.ok(
      executorProfileRoot(options.dataDir, "demo", "personal") !==
        executorProfileRoot(options.dataDir, "other-bot", "personal"),
    );
    assert.ok(
      logs.some((line) =>
        /stays unavailable until this bot signs in/.test(line),
      ),
    );
  }));

test("manual OAuth removal then CLI addition keeps drafts clean on save/reopen and discard", async (t) =>
  withDir("fio-exswap-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    const ref = newRef("oauth", "demo");
    const yaml = `name: demo
mcp_servers:
  - { name: executor, type: http, url: ${EXECUTOR_MCP_URL}, bearer_env: ${ref} }
`;
    const { doc, run } = menu(t, yaml);
    // Discard a partially-configured CLI row: nothing is added.
    await run({ dataDir, env: { PATH: bin } }, "3", "work", "y", "b");
    assert.equal(doc.toJS().mcp_servers.length, 1);
    // Remove OAuth, add CLI, save — then reopen and remove the CLI too.
    await run(
      { dataDir, env: { PATH: bin } },
      "r",
      "1",
      "y",
      "3",
      "work",
      "y",
      "s",
    );
    const servers = doc.toJS().mcp_servers;
    assert.equal(servers.length, 1);
    assert.equal(servers[0].type, "executor");
    assert.match(servers[0].profile, /^[a-f0-9]{18}$/);
    assert.ok(!doc.toString().includes(ref));
    // Reopen like a fresh run: the row survives save and parses.
    const { doc: again, run: runAgain } = menu(t, doc.toString());
    const parsed = parseConfig(
      `bots:
  - name: demo
    channel: { type: console }
    agent: { command: /bin/true }
    mcp_servers:
      - name: executor-work
        type: executor
        connection: work
        profile: ${servers[0].profile}
`,
      { baseDir: dir, env: {} },
    );
    assert.equal(parsed.bots[0].mcpServers[0].type, "executor");
    assert.match(parsed.bots[0].mcpServers[0].profile!, /^[a-f0-9]{18}$/);
    await runAgain({ dataDir, env: { PATH: bin } }, "r", "1", "y", "s");
    assert.equal(again.toJS().mcp_servers.length, 0);
  }));

test("a missing CLI offers the verified private install via system tar, then saves the private path", async (t) =>
  withDir("fio-exinst-", async (dir) => {
    const { doc, run } = menu(t);
    const dataDir = join(dir, "data");
    const bytes = realTarGz(dir);
    const { fetchImpl, requests } = installFakes(VERSION, bytes);
    await run(
      { dataDir, env: { PATH: join(dir, "empty") }, fetchImpl },
      "3",
      "work",
      "y",
      "n",
      "s",
    );
    const binary = executorInstallBinary(dataDir);
    assert.ok(
      requests.some((u) => u.includes(`executor@${VERSION}/SHA256SUMS`)),
    );
    assert.ok(existsSync(binary));
    accessSync(binary, constants.X_OK);
    const long = readdirSync(join(dataDir, "executor-cli", "package")).find(
      (n) => n.length > 100,
    );
    assert.ok(long, "long tar paths survive the system tar extract");
    const server = doc.toJS().mcp_servers[0];
    assert.equal(server.command, binary);
  }));

test("a version or checksum mismatch aborts the install and keeps any working install", async () =>
  withDir("fio-exbad-", async (dir) => {
    const dataDir = join(dir, "data");
    // Pre-existing working private install must survive a failed update.
    const installed = executorInstallBinary(dataDir);
    mkdirSync(dirname(installed), { recursive: true });
    writeFileSync(installed, FAKE_EXECUTOR, { mode: 0o700 });
    const bytes = realTarGz(dir);
    const env = { PATH: join(dir, "empty") };
    const run: ExecutorRun = (_command, args) =>
      args[0] === "--version"
        ? { status: 0, stdout: `executor v${VERSION}\n`, stderr: "" }
        : { status: 0, stdout: "", stderr: "" };
    // Corrupted bytes fail the SHA256SUMS check before anything is touched.
    const { fetchImpl: badSum } = installFakes(
      VERSION,
      bytes,
      Buffer.concat([bytes, Buffer.from("x")]),
    );
    await assert.rejects(
      installExecutorCli({ dataDir, env, fetchImpl: badSum, run }),
      /checksum/i,
    );
    assert.equal(readFileSync(installed, "utf8"), FAKE_EXECUTOR);
    // A real archive that reports a different --version than the release is
    // rejected before it can replace the working install.
    const { fetchImpl: wrongVersion } = installFakes("2.0.0-beta.89", bytes);
    await assert.rejects(
      installExecutorCli({ dataDir, env, fetchImpl: wrongVersion, run }),
      /version/i,
    );
    assert.equal(readFileSync(installed, "utf8"), FAKE_EXECUTOR);
  }));

test("config parses executor entries with a derived per-login profile and rejects bad rows", () =>
  withDir("fio-exparse-", async (dir) => {
    const config = parseConfig(
      `bots:
  - name: demo
    channel: { type: console }
    agent: { command: /bin/true }
    mcp_servers:
      - { name: executor-work, type: executor, connection: work, profile: a1b2c3d4e5f60708 }
`,
      { baseDir: dir, env: {} },
    );
    const [server] = config.bots[0].mcpServers;
    assert.equal(server.type, "executor");
    if (server.type === "executor") {
      assert.equal(server.connection, "work");
      assert.equal(server.command, "executor");
      assert.equal(server.profile, "a1b2c3d4e5f60708");
      assert.equal(
        server.profileDir,
        executorProfileDir(config.dataDir, "demo", "work", "a1b2c3d4e5f60708"),
      );
    }
    const bad = inspectConfig(
      `bots:
  - name: demo
    channel: { type: console }
    agent: { command: /bin/true }
    mcp_servers:
      - { name: executor-work, type: executor }
      - { name: bad, type: executor, connection: work, profile: "../escape" }
`,
      { baseDir: dir, env: {} },
    );
    assert.ok(
      bad.errors[0].some((issue) => /connection/.test(issue)),
      bad.errors[0].join("\n"),
    );
    assert.ok(
      bad.errors[0].some((issue) => /profile/.test(issue)),
      bad.errors[0].join("\n"),
    );
  }));

test("runtime launches env -i with an isolated profile and isolates unsigned or absent CLIs", async () =>
  withDir("fio-exrt-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    const profileDir = executorProfileDir(dataDir, "demo", "work", "pid1");
    const server = {
      name: "executor-work",
      type: "executor" as const,
      connection: "work",
      command: "executor",
      profile: "pid1",
      profileDir,
    };
    const ambient = {
      PATH: bin,
      HOME: "/ambient-home",
      EXECUTOR_API_KEY: "ambient-key",
      EXECUTOR_ACCESS_TOKEN: "ambient-token",
      EXECUTOR_HOST: "https://wrong.example",
      EXECUTOR_DATA_DIR: "/ambient-data",
    };
    const skipped: number[] = [];
    const unsigned = await runtimeServers(
      [
        server,
        {
          name: "extra",
          type: "http",
          url: "https://x.example/mcp",
          headersEnv: {},
        },
      ],
      { mcpCapabilities: { http: true } },
      ambient,
      dataDir,
      { onUnavailable: (i) => skipped.push(i) },
    );
    assert.deepEqual(skipped, [0]);
    assert.equal(unsigned.length, 1);
    await assert.rejects(
      runtimeServers(
        [server],
        { mcpCapabilities: { http: true } },
        ambient,
        dataDir,
      ),
      McpCredentialError,
    );
    markSignedIn(profileDir, "work");
    const [spec] = await runtimeServers(
      [server],
      { mcpCapabilities: { http: true } },
      ambient,
      dataDir,
    );
    if (!("command" in spec)) throw new Error("Expected a stdio MCP spec");
    assert.equal(spec.name, "executor-work");
    // The bridge launches via env -i: ambient variables cannot leak.
    assert.equal(spec.command, "/usr/bin/env");
    assert.equal(spec.args[0], "-i");
    const vars = Object.fromEntries(
      spec.args
        .slice(1)
        .filter((a) => /^[A-Z_]+=/.test(a))
        .map((a) => a.split("=") as [string, string]),
    );
    assert.equal(vars.HOME, profileDir);
    assert.equal(vars.EXECUTOR_HOST, EXECUTOR_CLOUD_HOST);
    assert.equal(vars.EXECUTOR_API_KEY, "");
    assert.equal(vars.EXECUTOR_ACCESS_TOKEN, "");
    assert.equal(vars.EXECUTOR_DATA_DIR, join(profileDir, "data"));
    assert.equal(vars.XDG_STATE_HOME, join(profileDir, ".local", "state"));
    assert.equal(vars.PATH, bin);
    assert.deepEqual(spec.args.slice(-3), [
      "mcp",
      "--host",
      EXECUTOR_CLOUD_HOST,
    ]);
    assert.ok(spec.args[spec.args.length - 4].endsWith("/executor"));
    await assert.rejects(
      runtimeServers(
        [{ ...server, command: join(dir, "absent-executor") }],
        { mcpCapabilities: { http: true } },
        ambient,
        dataDir,
      ),
      SessionSetupError,
    );
  }));

test("health reports signin before login and setup without the CLI", async () =>
  withDir("fio-exhealth-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    const profileDir = executorProfileDir(dataDir, "demo", "work", "p1");
    const server = {
      name: "executor-work",
      type: "executor" as const,
      connection: "work",
      command: "executor",
      profile: "p1",
      profileDir,
    };
    const env = { PATH: bin + delimiter + dirname(process.execPath) };
    let [report] = await checkMcpServers([server], { env, dataDir });
    assert.equal(report.health.state, "signin");
    markSignedIn(profileDir, "work");
    [report] = await checkMcpServers(
      [{ ...server, command: join(dir, "absent") }],
      { env, dataDir },
    );
    assert.equal(report.health.state, "setup");
    [report] = await checkMcpServers([server], {
      env,
      dataDir,
      timeoutMs: 15000,
    });
    assert.equal(report.health.state, "connected");
  }));

test("the spawned bridge runs under the isolated profile only (tools/list + tools/call loopback)", async () =>
  withDir("fio-exloop-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    const profileDir = executorProfileDir(dataDir, "demo", "work", "p1");
    markSignedIn(profileDir, "work");
    const server = {
      name: "executor-work",
      type: "executor" as const,
      connection: "work",
      command: "executor",
      profile: "p1",
      profileDir,
    };
    const ambient: Record<string, string> = {
      PATH: bin + delimiter + dirname(process.execPath),
      HOME: "/ambient-home",
      EXECUTOR_API_KEY: "ambient-key",
      EXECUTOR_HOST: "https://wrong.example",
    };
    const [spec] = await runtimeServers(
      [server],
      { mcpCapabilities: { http: true } },
      ambient,
      dataDir,
    );
    if (!("command" in spec)) throw new Error("Expected a stdio MCP spec");
    const child = spawn(spec.command, spec.args, {
      env: Object.fromEntries(spec.env.map((e) => [e.name, e.value])),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: any[] = [];
    let buffer = "";
    child.stdout.on("data", (d) => {
      buffer += d;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        try {
          messages.push(JSON.parse(buffer.slice(0, at)));
        } catch {}
        buffer = buffer.slice(at + 1);
      }
    });
    const send = (o: object) => child.stdin.write(JSON.stringify(o) + "\n");
    const wait = async (id: number) => {
      for (let i = 0; i < 200 && !messages.some((m) => m.id === id); i++)
        await new Promise((r) => setTimeout(r, 20));
      return messages.find((m) => m.id === id);
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "probe", version: "0" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "local.echo", arguments: {} },
    });
    const tools = await wait(2);
    const call = await wait(3);
    child.kill();
    assert.equal(tools.result.tools[0].name, "local.echo");
    assert.equal(call.result.content[0].text, "ok:local.echo");
    const spawnedEnv = JSON.parse(
      readFileSync(join(profileDir, "spawn-env.json"), "utf8"),
    );
    assert.equal(spawnedEnv.HOME, profileDir);
    assert.equal(spawnedEnv.EXECUTOR_HOST, EXECUTOR_CLOUD_HOST);
    assert.equal(spawnedEnv.EXECUTOR_API_KEY, "");
    // env -i gives the CLI exactly our variables: nothing ambient survives.
    for (const key of ["EXECUTOR_ACCESS_TOKEN", "EXECUTOR_DATA_DIR"])
      assert.notEqual(spawnedEnv[key], ambient[key]);
    assert.equal(spawnedEnv.PATH, ambient.PATH);
  }));

test("a fresh cron resolver reaches the same signed-in profile through the real path", async () =>
  withDir("fio-excron-", async (dir) => {
    const { bin } = fakeExecutor(dir);
    const dataDir = join(dir, "data");
    const profileDir = executorProfileDir(dataDir, "test", "work", "cron-id");
    markSignedIn(profileDir, "work");
    const h = await harness(
      dir,
      fakeBot(
        dir,
        {
          mcpServers: [
            {
              name: "executor-work",
              type: "executor",
              connection: "work",
              command: "executor",
              profile: "cron-id",
              profileDir,
            },
          ],
        },
        {
          FAKE_PROBE_MCP: "1",
          FAKE_RESPONSE: "scheduled output",
        },
      ),
      {
        env: {
          PATH: bin + delimiter + dirname(process.execPath),
          HOME: "/ambient-home",
          EXECUTOR_API_KEY: "ambient-key",
        },
      },
    );
    try {
      const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
      createSchedule(h.store, scope, "check both", { afterMinutes: 1 }, T0, {});
      h.clock.now += 60000;
      await h.relay.tick();
      await h.relay.tick();
      const [row] = scheduleHistory(h.store, scope, 1);
      assert.equal(row.state, "succeeded", row.error ?? undefined);
      const records = readAgentLog(dir).filter(
        (r) => r.method === "probe/result",
      );
      assert.equal(records.length, 1);
      assert.match(JSON.stringify(records[0]), /ok:local\.echo/);
      const spawnedEnv = JSON.parse(
        readFileSync(join(profileDir, "spawn-env.json"), "utf8"),
      );
      assert.equal(spawnedEnv.HOME, profileDir);
      assert.equal(spawnedEnv.EXECUTOR_API_KEY, "");
    } finally {
      await h.close();
    }
  }));

test("MCP provider shortcuts follow the displayed order", async (t) => {
  const { doc, logs, run } = menu(t);
  await run({}, "9", "b");
  assert.ok(logs.some((line) => /Choose 1, 2, 3, 4, 5/.test(line)));
  assert.deepEqual(logs.filter((line) => /^\d - /.test(line)).slice(0, 5), [
    "1 - Composio API key",
    "2 - Executor API key",
    "3 - Executor CLI",
    "4 - Executor custom connection link + OAuth PKCE",
    "5 - Custom URL",
  ]);
  assert.deepEqual(doc.toJS().mcp_servers, []);
});

test("fio setup configures the Executor CLI over a TTY with a synthetic CLI", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fio-expty-"));
  try {
    const file = join(dir, "fio.yaml");
    writeFileSync(
      file,
      `bots:
  - name: demo
    channel: { type: console }
    agent: { command: /bin/true }
`,
    );
    const { bin } = fakeExecutor(dir);
    const server = await listenRestart(file, dir, async () => {});
    t.after(() => server.close());
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
        import {main} from "${join(process.cwd(), "src", "main.ts")}";
        Object.defineProperty(process.stdin, "isTTY", {value:true});
        await main(["setup","--config",process.argv[1]]);
        `,
        file,
      ],
      {
        env: {
          PATH:
            bin +
            delimiter +
            dirname(process.execPath) +
            delimiter +
            "/usr/bin:/bin",
          EXECUTOR_API_KEY: "ambient-key",
          FIO_DATA_DIR: dir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end("2\n2\n1\n4\n3\nwork\ny\ns\ns\ns\ns\n");
    const status = await new Promise((r) => child.once("exit", r));
    assert.equal(status, 0, stderr + "\n" + stdout);
    const text = readFileSync(file, "utf8");
    assert.match(text, /type: executor/);
    assert.match(text, /connection: work/);
    const profile = text.match(/profile: ([a-f0-9]+)/)![1];
    const root = join(dir, "executor-cli", "profiles", "demo", "work", profile);
    const marker = JSON.parse(
      readFileSync(join(root, "fio-signin.json"), "utf8"),
    );
    assert.equal(marker.host, EXECUTOR_CLOUD_HOST);
    const spawned = JSON.parse(
      readFileSync(join(root, "spawn-env.json"), "utf8"),
    );
    assert.equal(spawned.HOME, root);
    assert.equal(spawned.EXECUTOR_API_KEY, "");
    const config = loadConfig(file);
    const saved = config.bots[0].mcpServers[0];
    assert.equal(saved.type, "executor");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
