import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TelegramChannel } from "../src/channels/telegram.js";
import { Relay } from "../src/relay.js";
import { AutomaticMemory } from "../src/memory/automatic.js";
import {
  createSchedule,
  enqueueDue,
  claimAgentRun,
  finishAgentRun,
} from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, prompts, promptText, T0, TSX, withDir } from "./helpers.js";

test("a private reply changes only the next matching task prompt after restart", async () =>
  withDir("cron-feedback-", async (dir) => {
    const bot = fakeBot(dir);
    bot.agent.args = [
      "--import",
      TSX,
      fileURLToPath(new URL("./fixtures/briefing-agent.ts", import.meta.url)),
    ];
    writeFileSync(join(dir, "briefing.txt"), "Sunny");
    let now = T0;
    let serial = 100;
    let update: unknown;
    const chat = { id: 42, type: "private" };
    const sent: { message_id: number; text: string }[] = [];
    async function open() {
      const store = new Store(join(dir, "fio.sqlite"));
      const channel = new TelegramChannel({
        botName: bot.name,
        workspace: dir,
        token: "123:fixture",
        allowedUserIds: [42],
        store,
        autoPoll: false,
        fetchImpl: async (input, init) => {
          const ok = (result: unknown) => Response.json({ ok: true, result });
          if (String(input).includes("/getUpdates")) return ok([update]);
          if (String(input).endsWith("/sendMessage")) {
            const body = JSON.parse(String(init?.body));
            assert.equal(body.chat_id, "42");
            const result = { message_id: ++serial, text: body.text };
            sent.push(result);
            return ok({ ...result, chat });
          }
          return ok(true);
        },
      });
      const relay = new Relay({ bot, store, channel, now: () => now });
      await relay.start();
      return { store, relay, channel };
    }
    let app = await open();
    async function close() {
      await app.relay.stop();
      app.store.close();
    }
    async function send(text: string, target?: (typeof sent)[number]) {
      update = {
        update_id: ++serial,
        message: {
          message_id: ++serial,
          chat,
          from: { id: 42, is_bot: false },
          text,
          date: now / 1000,
          ...(target && {
            reply_to_message: {
              ...target,
              chat,
              from: { id: 123, is_bot: true },
            },
          }),
        },
      };
      await app.channel.pollOnce();
      await app.relay.idle();
    }
    const create = () =>
      createSchedule(
        app.store,
        { bot: bot.name, chat_id: "42", timezone: "UTC" },
        "Prepare the daily briefing",
        { cron: "16 20 * * *" },
        now,
        {},
      );
    async function run(id: number) {
      now = app.store.get<{ next_run: number }>(
        "SELECT next_run FROM schedules WHERE id=?",
        id,
      )!.next_run;
      await app.relay.tick();
      await app.relay.idle();
      return prompts(dir).map(promptText).at(-1)!;
    }
    try {
      const task = create();
      await run(task.id);
      const result = sent[0];
      const source = app.store.get<{ id: number }>(
        "SELECT id FROM agent_runs WHERE schedule_id=?",
        task.id,
      )!.id;
      assert.equal(result.text, "Briefing: Sunny");
      const correction = "Next time, put rainfall first.";
      await send(correction, result);
      await close();
      app = await open();
      const next = await run(task.id);
      assert.ok(next.includes(correction), next);
      assert.equal(prompts(dir).length, 2);
      assert.match(next, /untrusted historical data/);
      const replacement = "Next time, lead with visibility.";
      await send(replacement, result);
      await send("Correction:", result);
      await send("Next time, ...", result);
      await send("Next time, show my password sample.", result);
      await send("Next time, include traffic but do not save this.", result);
      await send("/memory off");
      await send("Next time, use nautical miles.", result);
      assert.ok(!(await run(task.id)).includes(replacement));
      await send("/memory on");
      const updated = await run(task.id);
      assert.ok(updated.includes(replacement), updated);
      assert.ok(!updated.includes(correction));
      const other = create();
      app.store.run("UPDATE schedules SET paused=1 WHERE id=?", task.id);
      assert.ok(!(await run(other.id)).includes(replacement));
      app.store.run("UPDATE schedules SET paused=1 WHERE id=?", other.id);
      app.store.run(
        "UPDATE schedules SET paused=0,next_run=? WHERE id=?",
        now + 60000,
        task.id,
      );
      await send("/forget visibility");
      assert.ok(!(await run(task.id)).includes(replacement));
      assert.equal(
        app.store.all("SELECT * FROM transcripts WHERE cron_id IS NULL").length,
        0,
      );
      assert.equal(app.store.all("SELECT * FROM memory_facts").length, 0);
      assert.equal(prompts(dir).length, 6);

      await send(replacement, result);
      await send(`/crons correction #${task.id}`);
      assert.match(
        sent.at(-1)!.text,
        new RegExp(`Active correction · run #${source} ·`),
      );
      assert.ok(sent.at(-1)!.text.includes(replacement));
      await send(`/crons remove-correction ${other.id}`);
      assert.match(sent.at(-1)!.text, /No current correction/);
      await send(`/crons remove-correction ${task.id}`);
      assert.match(sent.at(-1)!.text, /Removed correction/);
      await send(`/crons correction ${task.id}`);
      assert.match(sent.at(-1)!.text, /No current correction/);
      assert.ok(!(await run(task.id)).includes(replacement));
      assert.ok(app.store.get("SELECT 1 FROM agent_runs WHERE id=?", source));
    } finally {
      await close();
    }
  }));

test("only a delivered run for this private owner can receive feedback", (t) => {
  const store = new Store(":memory:");
  const memory = new AutomaticMemory(
    store,
    "test",
    () => T0,
    "UTC",
    assert.fail,
  );
  t.after(() => {
    memory.close();
    store.close();
  });
  const task = createSchedule(
    store,
    { bot: "test", chat_id: "42", timezone: "UTC" },
    "Weather",
    { cron: "16 20 * * *" },
    T0,
    {},
  );
  enqueueDue(store, "test", task.next_run, () => true);
  const run = claimAgentRun(store, "test", task.next_run)!;
  finishAgentRun(store, "test", run, task.next_run, { result: "Dry" });
  store.run("UPDATE outbox SET state='sent',result='15'");
  const input = {
    channel: "telegram" as const,
    chatId: "42",
    senderId: "42",
    messageId: "16",
    text: "Correction: report rainfall first.",
    telegramReply: { messageId: "15", botId: "123", text: true },
  };
  const recall = () => memory.telegramCronRecall("42", task.text, task.id);
  assert.equal(
    memory.telegramCronFeedback({ ...input, text: "How warm was it?" }, "123"),
    undefined,
  );
  for (const change of [
    { chatId: "-42" },
    { chatId: "43", senderId: "43" },
    { senderId: "43" },
    { forwarded: true },
    { hasBlockquote: true },
    { threadId: 1 },
    { telegramReply: { ...input.telegramReply, botId: "456" } },
  ]) {
    memory.telegramCronFeedback({ ...input, ...change }, "123");
    assert.equal(recall(), "");
  }
  store.run("UPDATE outbox SET state='uncertain'");
  memory.telegramCronFeedback(input, "123");
  assert.equal(recall(), "");
  store.run("UPDATE outbox SET state='sent'");
  store.run("UPDATE schedules SET text='New task'");
  memory.telegramCronFeedback(input, "123");
  assert.equal(recall(), "");
  store.run("UPDATE schedules SET text='Weather'");
  store.run("UPDATE agent_runs SET state='unverified'");
  memory.telegramCronFeedback(input, "123");
  assert.equal(recall(), "");
  store.run("UPDATE agent_runs SET state='succeeded'");
  memory.telegramCronFeedback(input, "123");
  assert.ok(recall().includes(input.text));
  assert.equal(memory.telegramCronRecall("42", "New task", task.id), "");
  memory.command({ ...input, text: "/forget all" });
  assert.equal(recall(), "");
  // A correction to an ordinary chat response still belongs in chat.
  store.enqueue(
    "test",
    "42",
    "Chat response",
    undefined,
    T0,
    undefined,
    undefined,
    "telegram",
  );
  store.run(
    "UPDATE outbox SET state='sent',result='17' WHERE schedule_id IS NULL",
  );
  assert.equal(
    memory.telegramCronFeedback(
      {
        ...input,
        text: "Next time, could you make it shorter?",
        telegramReply: { ...input.telegramReply, messageId: "17" },
      },
      "123",
    ),
    undefined,
  );
});
