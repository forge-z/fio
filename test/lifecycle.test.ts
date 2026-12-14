import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { Store } from "../src/store.js";
import {
  fakeBot,
  harness,
  promptText,
  prompts,
  readAgentLog,
  withDir,
} from "./helpers.js";

const PREFIX =
  '[fio · telegram · 2026-12-12 20:15 UTC]\nYour bot name is "test", not the underlying agent or model. Keep your configured persona and role.';

async function until(check: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("/stop cancels the running turn and clears the queue", async () => {
  await withDir("fio-life-stop-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("SLOW job");
      await until(() => prompts(dir).length === 1);
      await h.channel.push("queued one");
      await h.channel.push("/stop");
      await h.relay.idle();
      const log = readAgentLog(dir);
      const cancel = log.find((line) => line.method === "session/cancel");
      assert.ok(cancel, "session/cancel was sent");
      assert.equal(cancel.params.sessionId, prompts(dir)[0]!.params.sessionId);
      assert.equal(prompts(dir).length, 1, "the queued message was dropped");
      assert.deepEqual(h.channel.texts(), ["Stopped."]);
      const turn = h.store.get<{ stop_reason: string }>(
        "SELECT stop_reason FROM turns",
      );
      assert.equal(turn?.stop_reason, "cancelled");
      await h.channel.push("/stop");
      await h.relay.idle();
      assert.equal(h.channel.texts().at(-1), "Nothing to stop.");
    } finally {
      await h.close();
    }
  });
});

test("after a restart the same session is resumed with session/load", async () => {
  await withDir("fio-life-restart-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    try {
      const first = await harness(dir, fakeBot(dir), { store });
      await first.channel.push("before restart", "42", "tg-1");
      await first.relay.idle();
      await first.close();

      const second = await harness(dir, fakeBot(dir), { store });
      try {
        await second.channel.push("after restart", "42", "tg-2");
        await second.relay.idle();
        const log = readAgentLog(dir);
        const sent = prompts(dir);
        assert.equal(sent.length, 2);
        assert.notEqual(sent[0]!.pid, sent[1]!.pid, "a new agent process");
        const load = log.find((line) => line.method === "session/load");
        assert.ok(load, "session/load was used");
        assert.equal(load.pid, sent[1]!.pid);
        assert.equal(load.params.sessionId, sent[0]!.params.sessionId);
        assert.equal(sent[1]!.params.sessionId, sent[0]!.params.sessionId);
        assert.equal(
          log.filter((line) => line.method === "session/new").length,
          1,
        );
        assert.equal(promptText(sent[1]!), `${PREFIX}\nafter restart`);
        assert.equal(
          second.channel.texts()[0],
          "reply 2 to: after restart",
          "replayed history is not sent as a reply",
        );
      } finally {
        await second.close();
      }
    } finally {
      store.close();
    }
  });
});

test("an agent crash mid-turn tells the chat and does not replay the prompt", async () => {
  await withDir("fio-life-crash-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("please CRASH");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
      assert.equal(h.channel.texts().length, 1);
      assert.match(
        h.channel.texts()[0]!,
        /The agent stopped unexpectedly\. This turn failed and was not retried/,
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(prompts(dir).length, 1, "still no replay");
      const turn = h.store.get<{ error: string }>("SELECT error FROM turns");
      assert.match(turn?.error ?? "", /closed|exited/);
      // The next message works: a new process loads the same session.
      await h.channel.push("ok now");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2);
      assert.equal(sent[1]!.params.sessionId, sent[0]!.params.sessionId);
      assert.equal(promptText(sent[1]!).split("\n").at(-1), "ok now");
      assert.doesNotMatch(promptText(sent[1]!), /CRASH/);
    } finally {
      await h.close();
    }
  });
});

test("an idle agent process exits after idle_exit_minutes and is resumed on the next message", async () => {
  await withDir("fio-life-idle-", async (dir) => {
    const base = fakeBot(dir);
    const bot = { ...base, agent: { ...base.agent, idleExitMinutes: 0.003 } };
    const h = await harness(dir, bot);
    try {
      await h.channel.push("one");
      await h.relay.idle();
      await until(() => h.relay.liveAgents() === 0);
      await h.channel.push("two");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.notEqual(sent[0]!.pid, sent[1]!.pid);
      assert.equal(sent[1]!.params.sessionId, sent[0]!.params.sessionId);
    } finally {
      await h.close();
    }
  });
});

test("one agent process per chat", async () => {
  await withDir("fio-life-chats-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("from a", "100");
      await h.channel.push("from b", "200");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2);
      assert.notEqual(sent[0]!.pid, sent[1]!.pid);
      assert.notEqual(sent[0]!.params.sessionId, sent[1]!.params.sessionId);
      assert.equal(h.relay.liveAgents(), 2);
      const chats = new Set(h.channel.sent.map((item) => item.chatId));
      assert.deepEqual([...chats].sort(), ["100", "200"]);
    } finally {
      await h.close();
    }
  });
});

test("Telegram keeps typing during a silent ACP turn and stops refreshing after the answer", async () => {
  await withDir("fio-typing-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("SLOW job");
      await until(() => prompts(dir).length === 1);
      await until(
        () => h.channel.typings >= 2 || h.channel.texts().includes("slow done"),
      );
      assert.ok(
        h.channel.typings >= 2,
        "typing must refresh without ACP updates",
      );
      assert.deepEqual(h.channel.texts(), []);
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), ["slow done"]);
      const completed = h.channel.typings;
      await new Promise((resolve) => setTimeout(resolve, 4050));
      assert.equal(h.channel.typings, completed);
    } finally {
      await h.close();
    }
  });
});

test("an agent crash logs static lines without the chat ID or diagnostics", async () => {
  await withDir("fio-life-crash-log-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("please CRASH", "1001");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
      assert.equal(h.channel.texts().length, 1);
      assert.match(
        h.channel.texts()[0]!,
        /The agent stopped unexpectedly\. This turn failed and was not retried/,
      );
      assert.deepEqual(
        h.logs.filter((line) => line.startsWith("turn failed")),
        ["turn failed: agent exited; not retried."],
      );
      // The exit notice is logged once the relay observes the process exit.
      await until(() =>
        h.logs.some((line) => line.startsWith("agent process")),
      );
      assert.doesNotMatch(h.logs.join("\n"), /1001/);
      assert.deepEqual(
        h.logs.filter((line) => line.startsWith("agent process")),
        ["agent process exited."],
      );
    } finally {
      await h.close();
    }
  });
});

test("a failed agent turn logs a static line without the error text or chat ID", async () => {
  await withDir("fio-life-error-log-", async (dir) => {
    // FAKE_ERROR makes the fake agent fail the prompt with the sentinel
    // "synthetic-secret" on both stderr and ACP.
    // No scheduling MCP in memory: ACP forwards the raw failure.
    const store = new Store(":memory:");
    const h = await harness(dir, fakeBot(dir, {}, { FAKE_ERROR: "1" }), {
      store,
    });
    try {
      await h.channel.push("hello", "2002");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
      assert.equal(h.channel.texts().length, 1, "the chat is told once");
      assert.doesNotMatch(h.logs.join("\n"), /synthetic-secret|2002/);
      assert.deepEqual(
        h.logs.filter((line) => line.startsWith("turn failed")),
        ["turn failed: agent error; not retried."],
      );
    } finally {
      await h.close();
      store.close();
    }
  });
});
