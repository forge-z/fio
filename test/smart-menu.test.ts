import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type {
  Channel,
  InboundMessage,
  InlineKeyboard,
} from "../src/channels/channel.js";
import { cronMenu } from "../src/channels/telegram-crons.js";
import { Store } from "../src/store.js";
import {
  claimAgentRun,
  finishAgentRun,
  createSchedule,
  listSchedules,
} from "../src/schedule/schedules.js";

const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
const now = Date.UTC(2030, 0, 1);
function fixture(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let messageId = "",
    text = "",
    keyboard: InlineKeyboard = [],
    serial = 0,
    flushed = 0;
  const botId = "123";
  const channel: Channel = {
    id: "telegram",
    telegramBotId: botId,
    async typing() {},
    async sendMedia() {
      throw Error("unexpected send");
    },
    async start() {},
    async stop() {},
    async sendText() {
      throw Error("unexpected send");
    },
    async showMenu(_, body, buttons, id) {
      text = body;
      keyboard = buttons;
      return (messageId = id ?? String(++serial));
    },
  };
  const send = (extra: Partial<InboundMessage>, open = false) =>
    cronMenu(
      store,
      scope,
      channel,
      {
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId,
        text: "",
        ...extra,
      },
      now,
      open,
      () => true,
      () => {
        flushed++;
      },
    );
  const button = (label: string) => {
    const entry = keyboard.flat().find((b) => b.text === label);
    assert.ok(entry, "Missing " + label + " in " + text);
    return entry.callback_data;
  };
  const click = (callbackData: string) =>
    send({ callbackData, telegramCallbackBotId: botId });
  return {
    store,
    text: () => text,
    rows: () => listSchedules(store, scope),
    flushed: () => flushed,
    open: () => send({}, true),
    button,
    click,
    async choose(...labels: string[]) {
      for (const label of labels)
        assert.equal(await click(button(label)), undefined);
    },
    reply: (text: string) =>
      send({ text, telegramReply: { messageId, botId, text: true } }),
  };
}

test("Agent task creation reviews an owned prompt and requires confirmation", async (t) => {
  const f = fixture(t);
  await f.open();
  await f.choose("Create agent task", "One time", "10 min");
  assert.match(f.text(), /prompt/i);
  assert.equal(await f.reply("/stop"), undefined);
  assert.match(f.text(), /agent task/i);
  assert.match(f.text(), /\/stop/);
  assert.equal(f.rows().length, 0);
  f.button("Confirm create");
});

test("Only a reviewed, unchanged reminder can be converted", async (t) => {
  const f = fixture(t);
  const original = createSchedule(
    f.store,
    scope,
    "weekly",
    { cron: "0 9 * * 1" },
    now,
  );
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Convert to agent task");
  assert.match(f.text(), /weekly/);
  assert.match(f.text(), /agent prompt/i);
  assert.deepEqual({ ...f.rows()[0] }, original);
  const confirm = f.button("Confirm conversion");
  f.store.run("UPDATE schedules SET text='different'");
  assert.match((await f.click(confirm)) ?? "", /changed/);
  assert.equal(f.rows()[0].text, "different");
});

test("Confirmed agent creation and switching back to literal reminders", async (t) => {
  const f = fixture(t);
  await f.open();
  await f.choose("Create agent task", "One time", "10 min");
  await f.reply("Summarize");
  await f.choose("Confirm create");
  assert.equal(f.rows()[0].kind, "agent");
  assert.match(f.text(), /Agent task #1/);
  await f.choose(
    "← Back",
    "Create agent task",
    "Back",
    "Create reminder",
    "One time",
    "5 min",
  );
  await f.reply("NOTHING");
  await f.choose("Confirm create");
  assert.equal(f.rows().find((r) => r.id === 2)?.kind, "reminder");
});

test("Conversion preserves the schedule and explicitly changes the kind", async (t) => {
  const f = fixture(t);
  const original = createSchedule(
    f.store,
    scope,
    "weekly",
    { cron: "0 9 * * 1" },
    now,
  );
  await f.open();
  await f.choose(
    "Jan 7 09:00 · weekly",
    "Convert to agent task",
    "Confirm conversion",
  );
  assert.deepEqual({ ...f.rows()[0] }, { ...original, kind: "agent" });
  assert.match(f.text(), /Agent task #1/);
  await f.choose("← Back", "Jan 7 09:00 · weekly");
});

test("Agent prompt and timing edits require review", async (t) => {
  const f = fixture(t);
  createSchedule(f.store, scope, "weekly", { cron: "0 9 * * 1" }, now, {});
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Edit prompt");
  await f.reply("/stop");
  assert.equal(f.rows()[0].text, "weekly");
  await f.choose("Confirm change", "Edit time", "One time", "30 min");
  assert.match(f.text(), /agent task/i);
  assert.equal(f.rows()[0].text, "/stop");
  assert.equal(f.rows()[0].cron, "0 9 * * 1");
  await f.choose("Confirm change");
  assert.equal(f.rows()[0].next_run, now + 1800000);
});

test("Model and effort overrides validate, review and reset independently", async (t) => {
  const f = fixture(t);
  createSchedule(f.store, scope, "weekly", { cron: "0 9 * * 1" }, now, {});
  await f.open();
  await f.choose("Jan 7 09:00 · weekly");
  for (const [label, key, value] of [
    ["Edit model", "model", "provider/test"],
    ["Edit effort", "effort", "high"],
  ] as const) {
    await f.choose(label);
    assert.match((await f.reply("invalid id")) ?? "", /Invalid/);
    assert.equal(await f.reply(value), undefined);
    assert.ok(f.text().includes(value));
    assert.equal(f.rows()[0][key], null);
    await f.choose("Confirm change");
    assert.equal(f.rows()[0][key], value);
  }
  assert.equal(f.rows()[0].model, "provider/test");
  await f.choose("Edit model", "Use bot default", "Confirm change");
  assert.equal(f.rows()[0].model, null);
  assert.equal(f.rows()[0].effort, "high");
  await f.choose("Edit effort", "Use bot default", "Confirm change");
  assert.equal(f.rows()[0].effort, null);
});

test("Run now reviews, queues and shows the manual run in history", async (t) => {
  const f = fixture(t);
  const row = createSchedule(
    f.store,
    scope,
    "weekly",
    { cron: "0 9 * * 1" },
    now,
    {},
  );
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Run now");
  assert.match(f.text(), /agent task/i);
  assert.equal(f.flushed(), 0);
  await f.choose("Confirm run now", "History");
  assert.equal(f.flushed(), 1);
  assert.equal(f.rows()[0].next_run, row.next_run);
  assert.match(f.text(), /Manual · Queued/);
  await f.choose("← Back", "← Back", "Recent runs");
  assert.match(f.text(), /#1.*Manual · Queued/);
});

test("Run history includes bounded results, duration, available usage and errors after one-shot removal", async (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 8; i++) {
    f.store.run(
      "INSERT INTO agent_runs(bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at,duration_ms,result,error,usage) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      scope.bot,
      scope.chat_id,
      i,
      "private instruction",
      "scheduled",
      i === 8 ? "failed" : "succeeded",
      now,
      now + 250,
      250,
      i === 8 ? null : "Briefing" + "x".repeat(9000),
      i === 8 ? "Failed to run" : null,
      '{"inputTokens":7,"outputTokens":2,"totalTokens":9}',
    );
  }
  await f.open();
  await f.choose("Recent runs");
  assert.match(f.text(), /Scheduled · Failed/);
  assert.match(f.text(), /Failed to run/);
  assert.match(f.text(), /Briefing/);
  assert.match(f.text(), /250 ms/);
  assert.match(f.text(), /9 tokens/);
  assert.doesNotMatch(f.text(), /private instruction/);
  assert.ok(f.text().length <= 4096);
});

test("Agent confirmations disclose workspace and tool access", async (t) => {
  const f = fixture(t);
  createSchedule(f.store, scope, "weekly", { cron: "0 9 * * 1" }, now);
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Convert to agent task");
  assert.match(f.text(), /workspace.*tools/i);
  await f.choose(
    "← Back",
    "← Back",
    "Create agent task",
    "Daily",
    "09",
    "00–09",
    "00",
  );
  await f.reply("briefing");
  assert.match(f.text(), /workspace.*tools/i);
});

test("History and Recent runs separate execution from result delivery", async (t) => {
  const f = fixture(t);
  createSchedule(f.store, scope, "weekly", { cron: "0 9 * * 1" }, now, {});
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Run now", "Confirm run now");
  const run = claimAgentRun(f.store, "test", now)!;
  finishAgentRun(f.store, "test", run, now + 1, { result: "report" });
  for (const [state, label] of [
    ["pending", "Queued"],
    ["sent", "Delivered"],
    ["failed", "Failed"],
    ["uncertain", "Delivery uncertain"],
  ]) {
    f.store.run(
      "UPDATE outbox SET state=?,result='private transport detail'",
      state,
    );
    await f.choose("History");
    assert.match(f.text(), /Succeeded/);
    assert.ok(f.text().includes(label), f.text());
    assert.doesNotMatch(f.text(), /private transport/);
    await f.choose("← Back");
  }
  await f.choose("← Back", "Recent runs");
  assert.match(f.text(), /Delivery uncertain/);
});

test("deletion review warns that queued agent work can still run", async (t) => {
  const f = fixture(t);
  createSchedule(f.store, scope, "weekly", { cron: "0 9 * * 1" }, now, {});
  await f.open();
  await f.choose("Jan 7 09:00 · weekly", "Delete…");
  assert.match(f.text(), /queued.*may still run/i);
});
