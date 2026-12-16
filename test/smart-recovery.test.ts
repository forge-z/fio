import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createSchedule, scheduleHistory } from "../src/schedule/schedules.js";
import {
  fakeBot,
  harness,
  prompts,
  readAgentLog,
  T0,
  withDir,
} from "./helpers.js";

const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
const once = { afterMinutes: 1 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

for (const persistent of [false, true])
  test(
    "completion write failure " +
      (persistent ? "becomes uncertain" : "retries only persistence"),
    () =>
      withDir("fio-write-", async (dir) => {
        const h = await harness(
          dir,
          fakeBot(dir, {}, { FAKE_RESPONSE: "report" }),
        );
        try {
          let attempts = 0;
          h.store.db.function("fail_send", () =>
            Number(++attempts === 1 || persistent),
          );
          h.store.db.exec(
            "CREATE TRIGGER broken BEFORE INSERT ON outbox WHEN fail_send() BEGIN SELECT RAISE(ABORT,'write failure'); END",
          );
          createSchedule(h.store, scope, "weekly", once, T0, {});
          h.clock.now += 60000;
          await h.relay.tick();
          await h.relay.tick();
          assert.equal(prompts(dir).length, 1);
          assert.equal(attempts, 2);
          const [row] = scheduleHistory(h.store, scope, 1);
          assert.equal(row.state, persistent ? "uncertain" : "succeeded");
          assert.deepEqual(h.channel.texts(), persistent ? [] : ["report"]);
        } finally {
          await h.close();
        }
      }),
  );

for (const reason of ["timeout", "shutdown"])
  test("delayed MCP setup cannot outlive task " + reason, (t) =>
    withDir("fio-delay-", async (dir) => {
      const h = await harness(dir, fakeBot(dir));
      const setup = deferred<never[]>();
      const started = deferred<void>();
      t.mock.method(
        h.relay as unknown as { mcpServers(): Promise<never[]> },
        "mcpServers",
        async () => {
          started.resolve();
          return setup.promise;
        },
      );
      try {
        if (reason === "timeout")
          t.mock.timers.enable({ apis: ["setTimeout"] });
        createSchedule(h.store, scope, "weekly", once, T0, {});
        h.clock.now += 60000;
        const tick = h.relay.tick();
        await started.promise;
        if (reason === "timeout") t.mock.timers.tick(15 * 60000);
        const end = reason === "shutdown" ? h.relay.stop() : tick;
        assert.equal(
          await Promise.race([
            end.then(() => true),
            wait(1000, false, { ref: false }),
          ]),
          true,
        );
        setup.resolve([]);
        await tick;
        assert.equal(
          readAgentLog(dir).some((l) => l.method === "session/new"),
          false,
        );
        assert.equal(
          scheduleHistory(h.store, scope, 1)[0].state,
          reason === "shutdown" ? "uncertain" : "failed",
        );
      } finally {
        setup.resolve([]);
        await h.close();
      }
    }),
  );

for (const leaderExit of [true, false])
  test(
    "scheduled cleanup reaches inherited ACP pipes with " +
      (leaderExit ? "an exited launcher" : "a stubborn descendant"),
    { skip: process.platform === "win32" },
    () =>
      withDir("fio-launch-", async (dir) => {
        const bot = fakeBot(dir);
        const marker = join(dir, "survived");
        const code = `
 const {spawn}=require("node:child_process");
 const child=spawn(process.execPath,process.argv.slice(1),{stdio:"inherit"});
 ${leaderExit ? "child.unref();process.exit(0);" : "child.on('exit',()=>process.exit(0));"}
 `;
        bot.agent.args = [
          "-e",
          code,
          "--",
          "-e",
          `
 process.on("SIGTERM",()=>{});
 setTimeout(()=>{require("node:fs").writeFileSync("survived","1");process.exit(1)},1850);
 require("node:fs").writeFileSync("ready","1");
 `,
        ];
        const h = await harness(dir, bot);
        try {
          createSchedule(h.store, scope, "work", once, T0, {});
          h.clock.now += 60000;
          const tick = h.relay.tick();
          for (let i = 0; i < 200 && !existsSync(join(dir, "ready")); i++)
            await wait(15);
          assert.ok(existsSync(join(dir, "ready")));
          const start = Date.now();
          await h.relay.stop();
          await tick;
          assert.ok(Date.now() - start < 1400, "blocked by descendant pipes");
          await wait(1950);
          assert.equal(existsSync(marker), false);
        } finally {
          await h.close();
        }
      }),
  );

test("failed finalization can be marked uncertain when storage recovers", () =>
  withDir("fio-storage-", async (dir) => {
    const h = await harness(dir, fakeBot(dir, {}, { FAKE_RESPONSE: "report" }));
    try {
      h.store.db.exec(
        "CREATE TRIGGER broken BEFORE UPDATE ON agent_runs WHEN OLD.state='running' BEGIN SELECT RAISE(ABORT,'write failure'); END",
      );
      createSchedule(h.store, scope, "weekly", once, T0, {});
      h.clock.now += 60000;
      await assert.rejects(h.relay.tick(), /write failure/);
      h.store.db.exec("DROP TRIGGER broken");
      await h.relay.tick();
      assert.equal(prompts(dir).length, 1);
      assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "uncertain");
      assert.deepEqual(h.channel.sent, []);
    } finally {
      await h.close();
    }
  }));
