import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChannelNotSent, ChannelOffline } from "../src/channels/channel.js";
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
      await h.channel.push("queued one", "42", "queued");
      await h.channel.push("/stop");
      await h.relay.idle();
      const log = readAgentLog(dir);
      const cancel = log.find((line) => line.method === "session/cancel");
      assert.ok(cancel, "session/cancel was sent");
      assert.equal(cancel.params.sessionId, prompts(dir)[0]!.params.sessionId);
      assert.equal(prompts(dir).length, 1, "the queued message was dropped");
      assert.equal(
        h.store.get<{ state: string }>(
          "SELECT state FROM inbound WHERE message_id='queued'",
        )?.state,
        "done",
      );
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

test("the interactive inbox replays queued payloads in order but never resends a running message", async () => {
  await withDir("fio-inbox-recovery-", async (dir) => {
    const bot = fakeBot(dir);
    const first = await harness(dir, bot);
    const states = (store: Store) =>
      store
        .all<{ state: string }>("SELECT state FROM inbound ORDER BY rowid")
        .map(({ state }) => state);
    try {
      await first.channel.push("SLOW interrupted", "42", "running");
      await until(() => prompts(dir).length === 1);
      await first.relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: "one",
        text: "queued first",
        forwarded: true,
      });
      await first.channel.push("queued second", "42", "two");
      assert.deepEqual(states(first.store), ["running", "queued", "queued"]);
    } finally {
      await first.close();
    }

    const second = await harness(dir, bot);
    try {
      await second.channel.push("SLOW interrupted", "42", "running");
      await second.channel.push("duplicate", "42", "one");
      await second.relay.idle();
      assert.deepEqual(states(second.store), ["uncertain", "done", "done"]);
      assert.match(
        second.logs.join("\n"),
        /1 interrupted message\(s\) marked uncertain; not resent/,
      );
      const prompt = prompts(dir).slice(1).map(promptText);
      assert.equal(prompt.length, 1);
      assert.match(
        prompt[0]!,
        /Forwarded Telegram message[^]*queued first[^]*queued second/,
      );
      assert.doesNotMatch(prompt[0]!, /interrupted|duplicate/);
      assert.equal(second.channel.sent.length, 1);
    } finally {
      await second.close();
    }
  });
});

test("the final outbox insert and inbox completion commit or roll back together", async () => {
  await withDir("fio-inbox-atomic-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      const state = (id: string) =>
        h.store.get<{ state: string }>(
          "SELECT state FROM inbound WHERE message_id=?",
          id,
        )?.state;
      h.store.db.exec(`
        CREATE TRIGGER fail_final AFTER INSERT ON outbox
        BEGIN SELECT RAISE(ABORT, 'synthetic outbox failure'); END
      `);
      await h.channel.push("reply transaction fails", "42", "failed");
      await h.relay.idle();
      assert.match(h.logs.join("\n"), /synthetic outbox failure/);
      assert.equal(state("failed"), "running");
      assert.deepEqual(h.store.all("SELECT id FROM outbox"), []);
      assert.deepEqual(h.channel.texts(), []);

      h.store.db.exec("DROP TRIGGER fail_final");
      h.channel.offline = true;
      await h.channel.push("reply transaction commits", "42", "success");
      await h.relay.idle();
      assert.equal(state("success"), "done");
      assert.deepEqual(
        h.store
          .all<{ text: string; state: string }>(
            "SELECT text, state FROM outbox",
          )
          .map((row) => ({ ...row })),
        [{ text: "reply 2 to: reply transaction commits", state: "pending" }],
      );
    } finally {
      await h.close();
    }
  });
});

test("legacy interactive dedupe rows migrate without becoming replayable", async () => {
  await withDir("fio-inbox-upgrade-", async (dir) => {
    const file = join(dir, "fio.sqlite");
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE inbound (
        bot TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
        received_at INTEGER NOT NULL, PRIMARY KEY (bot, chat_id, message_id)
      );
      INSERT INTO inbound VALUES ('test', '42', 'seen', 0);
    `);
    db.close();
    const store = new Store(file);
    try {
      assert.equal(store.markInbound("test", "42", "seen", 1), false);
      assert.deepEqual(store.recoverInbound("test", "telegram"), {
        interrupted: 0,
        queued: [],
      });
    } finally {
      store.close();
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

test("interactive blocks ignore tool data, updates and thoughts and retain the full aggregate", () =>
  withDir("fio-blocks-", async (dir) => {
    const chunk = (text: string) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
    const tool = (toolCallId: string) => ({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "private",
      rawInput: { arg: "secret" },
    });
    const updates = [
      tool("empty"),
      chunk("α"),
      chunk(" "),
      chunk("β"),
      tool("one"),
      tool("parallel"),
      chunk("二"),
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "one",
        status: "completed",
        rawOutput: { value: "secret" },
      },
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "secret" },
      },
      chunk("番"),
      tool("two"),
      chunk("  "),
    ];
    const h = await harness(
      dir,
      fakeBot(dir, {}, { FAKE_UPDATES: JSON.stringify(updates) }),
    );
    try {
      await h.channel.push("go");
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), ["α β", "二番"]);
      assert.equal(
        h.store.get<{ reply_chars: number }>("SELECT reply_chars FROM turns")
          ?.reply_chars,
        "α β\n\n二番  ".length,
      );
      await h.channel.push("/recall assistant 二番");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /α β\n\n二番/);
    } finally {
      await h.close();
    }
  }));

for (const offline of [false, true])
  test(
    "/stop drops late events and " +
      (offline ? "offline progress" : "title previews"),
    () =>
      withDir("fio-stop-", async (dir) => {
        // The fixture deliberately keeps emitting updates after cancellation.
        const script = [
          "First",
          { tool: "one" },
          { waitFor: join(dir, "resume") },
          "Late",
          { tool: "two" },
          "Last",
        ];
        const bot = fakeBot(
          dir,
          { progressMessages: true },
          { FAKE_SCRIPT: JSON.stringify(script) },
        );
        const h = await harness(dir, bot);
        try {
          h.channel.offline = offline;
          await h.channel.push("go");
          if (offline)
            await until(
              () =>
                !!h.store.get(
                  "SELECT 1 FROM outbox WHERE state='pending' AND text='… one'",
                ),
            );
          else await h.channel.waitFor(/… one/);
          await h.channel.push("/stop");
          await h.relay.idle();
          h.channel.offline = false;
          await h.relay.flush();
          assert.deepEqual(
            h.channel.texts(),
            offline ? ["Stopped."] : ["First", "… one", "Stopped."],
          );
        } finally {
          await h.close();
        }
      }),
  );

for (const [name, end, expected] of [
  [
    "interrupted",
    { stop: "max_tokens" },
    /^partial\n\n\(The agent stopped: max_tokens\.\)$/,
  ],
  ["error", { fail: true }, /could not run this turn/],
  ["cancelled", { stop: "cancelled" }, undefined],
] as const)
  test("progress followed by " + name, () =>
    withDir("fio-end-", async (dir) => {
      const store = new Store(":memory:");
      const script = ["First", { tool: "one" }, "partial", end];
      const bot = fakeBot(dir, {}, { FAKE_SCRIPT: JSON.stringify(script) });
      const h = await harness(dir, bot, { store });
      try {
        await h.channel.push("go");
        await h.relay.idle();
        const texts = h.channel.texts();
        assert.equal(texts[0], "First");
        assert.equal(texts.length, expected ? 2 : 1);
        if (expected) assert.match(texts[1], expected);
        assert.doesNotMatch(texts.join(" "), /synthetic-secret/);
      } finally {
        await h.close();
        store.close();
      }
    }),
  );

test("only user-facing message chunks reach interactive deliveries and recall", () =>
  withDir("fio-audience-", async (dir) => {
    const chunk = (text: string, role: string) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text, annotations: { audience: [role] } },
    });
    const hidden = chunk("orchid", "assistant");
    const updates = [
      chunk("First", "user"),
      hidden,
      { sessionUpdate: "tool_call", toolCallId: "one", title: "secret" },
      hidden,
      chunk("OK", "user"),
      hidden,
    ];
    const h = await harness(
      dir,
      fakeBot(dir, {}, { FAKE_UPDATES: JSON.stringify(updates) }),
    );
    try {
      await h.channel.push("go");
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), ["First", "OK"]);
      assert.equal(
        h.store.get<{ reply_chars: number }>("SELECT reply_chars FROM turns")
          ?.reply_chars,
        "Firstorchid\n\norchidOKorchid".length,
      );
      await h.channel.push("/recall assistant First");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /First\n\nOK/);
      assert.doesNotMatch(h.channel.texts().at(-1)!, /orchid/);
    } finally {
      await h.close();
    }
  }));

test("numbered approval requires confirmed delivery and an unexpired request", () =>
  withDir("fio-approval-offline-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(
        dir,
        {},
        {
          FAKE_SCRIPT: JSON.stringify(["First", { tool: "one" }]),
          FAKE_WAIT_PERMISSION: "1",
        },
      ),
    );
    const pending = () =>
      !!h.store.get("SELECT 1 FROM approvals WHERE state='pending'");
    try {
      h.channel.offline = true;
      await h.channel.push("go");
      await until(pending);
      await h.channel.push("1");
      assert.ok(pending(), "offline approval accepted a number");
      await h.relay.flush();
      h.channel.offline = false;
      await h.relay.flush();
      assert.equal(h.channel.texts()[0], "First");
      assert.match(h.channel.texts()[1]!, /Reply with the number/);
      h.clock.now += 11 * 60_000;
      await h.channel.push("1");
      assert.ok(pending(), "expired approval accepted a number");
      h.clock.now -= 11 * 60_000;
      await h.channel.push("3");
      await h.channel.waitFor(/permission: selected reject/);
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  }));

for (const approval of [false, true])
  test(
    "/stop during an offline retry withdraws " +
      (approval ? "approval" : "progress"),
    () =>
      withDir("fio-stop-retry-", async (dir) => {
        const h = await harness(
          dir,
          fakeBot(
            dir,
            {},
            {
              FAKE_SCRIPT: JSON.stringify(
                approval ? [] : ["First", { tool: "one" }],
              ),
              FAKE_WAIT_PERMISSION: "1",
            },
          ),
        );
        try {
          h.channel.offline = true;
          await h.channel.push("go");
          await until(
            () =>
              !!h.store.get("SELECT 1 FROM approvals WHERE state='pending'"),
          );
          await h.relay.flush();
          const send = h.channel.sendText.bind(h.channel);
          h.channel.sendText = async () => {
            h.channel.sendText = send;
            await h.channel.push("/stop");
            // Keep the retry in flight until the turn has finished cancelling.
            await until(() => !!h.store.get("SELECT 1 FROM turns"));
            throw new ChannelOffline();
          };
          await h.relay.flush();
          await h.relay.idle();
          h.channel.offline = false;
          await h.relay.flush();
          assert.deepEqual(h.channel.texts(), ["Stopped."]);
        } finally {
          await h.close();
        }
      }),
  );

for (const state of ["failed", "uncertain"])
  test("offline progress warns once when a later attempt is " + state, () =>
    withDir("fio-retry-warning-", async (dir) => {
      const h = await harness(
        dir,
        fakeBot(
          dir,
          {},
          {
            FAKE_SCRIPT: JSON.stringify(["Only block", { tool: "one" }]),
          },
        ),
      );
      try {
        h.channel.offline = true;
        await h.channel.push("go");
        await h.relay.idle();
        h.channel.offline = false;
        const send = h.channel.sendText.bind(h.channel);
        h.channel.sendText = async () => {
          h.channel.sendText = send;
          throw state === "failed"
            ? new ChannelNotSent("refused")
            : new Error("unknown");
        };
        await h.relay.flush();
        await h.relay.flush();
        assert.equal(
          h.store.get<{ state: string }>(
            "SELECT state FROM outbox WHERE text='Only block'",
          )?.state,
          state,
        );
        assert.equal(h.channel.sent.length, 1);
        assert.match(h.channel.texts()[0]!, /deliver/i);
      } finally {
        await h.close();
      }
    }),
  );

test("approval timeout withdraws the offline request before sending the timeout notice", () =>
  withDir("fio-approval-timeout-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(dir, { approvals: { timeoutMinutes: 0.005 } }),
    );
    try {
      h.channel.offline = true;
      await h.channel.push("PERMISSION");
      await until(
        () => !!h.store.get("SELECT 1 FROM outbox WHERE state='pending'"),
      );
      h.channel.offline = false;
      await h.relay.idle();
      assert.match(h.channel.texts()[0]!, /timed out/);
      assert.doesNotMatch(h.channel.texts().join(" "), /Reply with the number/);
    } finally {
      await h.close();
    }
  }));

test("a number cannot answer a Telegram approval card still in flight", () =>
  withDir("fio-approval-card-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    let release!: () => void;
    const card = new Promise<string>((resolve) => {
      release = () => resolve("card");
    });
    Object.assign(h.channel, { showMenu: () => card });
    try {
      await h.channel.push("PERMISSION");
      await until(
        () => !!h.store.get("SELECT 1 FROM approvals WHERE state='pending'"),
      );
      await h.channel.push("1");
      assert.ok(h.store.get("SELECT 1 FROM approvals WHERE state='pending'"));
      release();
      await card;
      await h.channel.push("3");
      await h.channel.waitFor(/permission: selected reject/);
    } finally {
      release();
      await h.close();
    }
  }));

test("Telegram recovery transitions the original inbox rows across an identity change", async () =>
  withDir("fio-life-swap-", async (dir) => {
    const file = join(dir, "fio.sqlite");
    const old = new Store(file);
    const message = {
      channel: "telegram" as const,
      chatId: "42",
      senderId: "42",
      messageId: "1",
      text: "legacy",
    };
    const interrupted = { ...message, telegramBotId: "111", text: "running" };
    const queued = { ...message, telegramBotId: "222", text: "queued" };
    try {
      for (const item of [message, interrupted, queued])
        assert.ok(old.markInbound("test", "42", "1", 1, item));
      old.transitionInbound("test", [interrupted], "queued", "running");
    } finally {
      old.close();
    }
    const reopened = new Store(file);
    try {
      const recovered = reopened.recoverInbound("test", "telegram");
      assert.deepEqual(recovered, {
        interrupted: 1,
        queued: [message, queued],
      });
      reopened.transitionInbound("test", recovered.queued, "queued", "running");
      reopened.transitionInbound("test", recovered.queued, "running", "done");
      assert.deepEqual(
        reopened
          .all<{ state: string }>("SELECT state FROM inbound ORDER BY rowid")
          .map((row) => row.state),
        ["done", "uncertain", "done"],
      );
    } finally {
      reopened.close();
    }
  }));
