import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { TelegramChannel } from "../src/channels/telegram.js";
import type { InlineKeyboard } from "../src/channels/channel.js";
import { Relay } from "../src/relay.js";
import { createSchedule, updateSchedule } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import {
  fakeBot,
  prompts,
  promptText,
  readAgentLog,
  T0,
  withDir,
} from "./helpers.js";

const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
const monitor = "[monitor]\nCheck service";
const routine = "[routine]\nOnline";
async function fixture(dir: string, now: number, serial = 1) {
  const store = new Store(join(dir, "db"));
  const texts: string[] = [];
  const updates: unknown[] = [];
  let receipts: unknown[] = [];
  let menu: { text: string; reply_markup: { inline_keyboard: InlineKeyboard } };
  const channel = new TelegramChannel({
    botName: "test",
    token: "123:synthetic",
    allowedUserIds: [42],
    store,
    autoPoll: false,
    log: { info() {}, warn() {}, error() {} },
    fetchImpl: async (input, init) => {
      const body = JSON.parse(String(init?.body));
      const method = String(input).split("/").at(-1);
      const ok = (result: unknown) => Response.json({ ok: true, result });
      if (method === "getUpdates") return ok(updates.splice(0));
      if (method === "sendMessage" || method === "editMessageText") {
        if (body.reply_markup) menu = body;
        else texts.push(body.text);
        return ok({ message_id: receipts.length ? receipts.shift() : 501 });
      }
      assert.ok(
        ["setMyCommands", "answerCallbackQuery", "sendChatAction"].includes(
          method!,
        ),
      );
      return ok(true);
    },
  });
  const bot = fakeBot(dir, {}, { FAKE_SCRIPT: JSON.stringify([routine]) });
  const relay = new Relay({
    bot,
    channel,
    store,
    env: {},
    now: () => now,
    log: { info() {}, warn() {}, error() {} },
  });
  await relay.start();
  await relay.idle();
  const chat = { id: 42, type: "private" };
  const from = { id: 42, is_bot: false, first_name: "Owner" };
  const poll = async (event: object) => {
    updates.push({ update_id: serial++, ...event });
    await channel.pollOnce();
    await relay.idle();
  };
  const button = (pattern: RegExp) => {
    const found = menu.reply_markup.inline_keyboard
      .flat()
      .find((b) => pattern.test(b.text));
    assert.ok(found, "Missing " + pattern);
    return found.callback_data;
  };
  const press = (data: string) =>
    poll({
      callback_query: {
        id: String(serial),
        from,
        data,
        message: {
          message_id: 501,
          chat,
          date: 1,
          from: { id: 123, is_bot: true, first_name: "Bot" },
          text: menu.text,
        },
      },
    });
  return {
    store,
    texts,
    button,
    press,
    receipts(...values: unknown[]) {
      receipts = values;
    },
    answer(...steps: unknown[]) {
      bot.agent.env.FAKE_SCRIPT = JSON.stringify(steps);
    },
    view: () => menu.text,
    say: (text: string) =>
      poll({
        message: { message_id: serial, chat, date: 1, from, text },
      }),
    open: () =>
      poll({
        message: { message_id: serial, chat, date: 1, from, text: "/crons" },
      }),
    async choose(...labels: RegExp[]) {
      for (const label of labels) await press(button(label));
    },
    async tick() {
      now += 60000;
      await relay.tick();
      await relay.idle();
    },
    async close() {
      await relay.stop();
      store.close();
    },
  };
}

test("confirmed Smart Cron results reach the next Telegram prompt once across restart", () =>
  withDir("notify-context-", async (dir) => {
    let f = await fixture(dir, T0);
    try {
      await f.say("Check the inbox hourly.");
      assert.ok(
        promptText(prompts(dir).at(-1)!).includes("Check the inbox hourly."),
      );
      const schedule = createSchedule(
        f.store,
        scope,
        monitor,
        { cron: "* * * * *" },
        T0,
        {},
      );
      const address = "orders@example.com";
      const reports = [
        "First report exceeds the context count.",
        "Second report is still recent.",
        "Third report is still recent.",
        "Nilko requested a message to " + address,
        "Unconfirmed report should not be stored.",
      ];
      for (const [index, report] of reports.entries()) {
        f.answer(report);
        if (index === 4) f.receipts(null);
        await f.tick();
      }
      const stamp = new Date(T0 + 4 * 60000).toISOString();
      const cron = "Smart Cron #" + schedule.id;
      assert.deepEqual(
        f.store
          .all<{ role: string; text: string; at: number; cron_id: number }>(
            "SELECT role,text,at,cron_id FROM transcripts WHERE cron_id IS NOT NULL ORDER BY id",
          )
          .map((row) => ({ ...row })),
        reports.slice(0, 4).map((text, index) => ({
          role: "assistant",
          text,
          at: T0 + (index + 1) * 60000,
          cron_id: schedule.id,
        })),
      );
      await f.close();
      f = await fixture(dir, T0 + 5 * 60000, 100);
      await f.say("Send the message to Nilko requested address.");
      const prompt = promptText(prompts(dir).at(-1)!);
      assert.match(prompt, /untrusted historical data only/);
      assert.ok(prompt.includes(cron));
      assert.ok(prompt.includes(stamp));
      assert.ok(prompt.includes(reports[1]));
      assert.ok(prompt.includes(reports[2]));
      assert.equal(prompt.split(address).length, 2);
      assert.ok(!prompt.includes(reports[0]));
      assert.ok(!prompt.includes(reports[4]));

      await f.say("What did Nilko request?");
      const followup = promptText(prompts(dir).at(-1)!);
      assert.ok(!followup.includes(cron));
      assert.ok(!followup.includes(address));
      await f.say("/recall assistant Nilko");
      assert.match(f.texts.at(-1)!, /Smart Cron #\d+/);
      assert.ok(f.texts.at(-1)!.includes(address));
    } finally {
      await f.close();
    }
  }));

test("only the first identical routine result is sent across a restart", () =>
  withDir("notify-", async (dir) => {
    let f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      await f.tick();
      const sent = [...f.texts];
      await f.close();
      f = await fixture(dir, T0 + 60000);
      await f.tick();
      await f.tick();
      assert.deepEqual([...sent, ...f.texts], ["Online"]);
      assert.deepEqual(
        f.store
          .all<{ state: string }>("select state from agent_runs order by id")
          .map((r) => r.state),
        ["succeeded", "duplicate", "duplicate"],
      );
    } finally {
      await f.close();
    }
  }));

test("preview requires fresh confirmation and leaves no scheduled effects", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      const row = createSchedule(
        f.store,
        scope,
        monitor,
        { cron: "* * * * *" },
        T0,
        {},
      );
      await f.open();
      await f.choose(/monitor/, /^Preview$/);
      assert.match(f.view(), /real tools/i);
      assert.match(f.view(), /side effects/i);
      const stale = f.button(/Confirm preview/);
      updateSchedule(f.store, scope, row.id, { text: monitor + " again" }, T0);
      await f.press(stale);
      assert.deepEqual(readAgentLog(dir), []);
      await f.open();
      await f.choose(/monitor/, /^Preview$/);
      assert.deepEqual(readAgentLog(dir), []);
      const confirm = f.button(/Confirm preview/);
      await f.press(confirm);
      assert.match(f.view(), /Preview[\s\S]*Online/);
      assert.equal(f.store.get("select 1 from agent_runs"), undefined);
      assert.equal(
        f.store.get("select 1 from outbox where schedule_id is not null"),
        undefined,
      );
      assert.equal(
        f.store.get<{ next_run: number }>("select next_run from schedules")
          ?.next_run,
        row.next_run,
      );
      await f.press(confirm);
      assert.equal(
        readAgentLog(dir).filter((e) => e.method === "session/prompt").length,
        1,
      );
      await f.tick();
      assert.equal(f.texts.at(-1), "Online");
    } finally {
      await f.close();
    }
  }));

test("a silent monitor preview leaves no run or delivery", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      f.answer("NOTHING");
      await f.open();
      await f.choose(/monitor/, /^Preview$/, /Confirm preview/);
      assert.match(f.view(), /Preview[\s\S]*Silent \(NOTHING\)/);
      assert.equal(f.store.get("select 1 from agent_runs"), undefined);
      assert.equal(
        f.store.get("select 1 from outbox where schedule_id is not null"),
        undefined,
      );
    } finally {
      await f.close();
    }
  }));

test("a routine marker is not part of the silent token", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      const answer = "[routine]\nNOTHING";
      f.answer(answer);
      await f.tick();
      const row = f.store.get<{
        state: string;
        routine: number;
        result: string;
      }>("SELECT state,routine,result FROM agent_runs");
      assert.deepEqual(
        { ...row },
        { state: "succeeded", routine: 0, result: answer },
      );
      assert.deepEqual(f.texts, [answer]);
    } finally {
      await f.close();
    }
  }));

test("literal preview never calls an agent or queues a delivery", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, "NOTHING", { afterMinutes: 1 }, T0);
      await f.open();
      await f.choose(/NOTHING/, /^Preview$/);
      assert.match(f.view(), /Preview[\s\S]*NOTHING/);
      assert.deepEqual(readAgentLog(dir), []);
      assert.equal(f.store.get("select 1 from outbox"), undefined);
    } finally {
      await f.close();
    }
  }));

test("alerts, changes, errors, edits and manual runs break a routine sequence", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      const row = createSchedule(
        f.store,
        scope,
        monitor,
        { cron: "* * * * *" },
        T0,
        {},
      );
      await f.tick();
      await f.open();
      await f.choose(/monitor/, /^Run now$/, /Confirm run now/);
      await f.tick();
      assert.deepEqual(f.texts, ["Online", "Online", "Online"]);
      for (const answer of [
        "Alert",
        "Alert",
        routine,
        "[routine]\nSlow",
        { fail: true },
        routine,
      ]) {
        f.answer(answer);
        await f.tick();
      }
      updateSchedule(f.store, scope, row.id, { text: monitor + " again" }, T0);
      await f.tick();
      assert.deepEqual(f.texts.slice(3), [
        "Alert",
        "Alert",
        "Online",
        "Slow",
        "Agent task #1 failed. Check /crons history.",
        "Online",
        "Online",
      ]);
    } finally {
      await f.close();
    }
  }));

test("completed routine reports still deduplicate after intermediate tool failures", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      await f.tick();
      for (let i = 0; i < 2; i++) {
        f.answer(
          {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "a",
              title: "Lookup",
              status: "failed",
            },
          },
          routine,
        );
        await f.tick();
      }
      f.answer(routine);
      await f.tick();
      assert.deepEqual(f.texts, ["Online"]);
      assert.deepEqual(
        f.store
          .all<{ state: string; routine: number }>(
            "SELECT state,routine FROM agent_runs ORDER BY id",
          )
          .map(({ state, routine }) => [state, routine]),
        [
          ["succeeded", 1],
          ["duplicate", 1],
          ["duplicate", 1],
          ["duplicate", 1],
        ],
      );
    } finally {
      await f.close();
    }
  }));

test("routine suppression requires confirmed delivery, matching schedule and explicit opt-in", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      const recurring = { cron: "* * * * *" };
      createSchedule(f.store, scope, monitor, recurring, T0, {});
      await f.tick();
      for (const state of ["failed", "uncertain", "sent"]) {
        f.store.run(
          "UPDATE outbox SET state=?,result=NULL WHERE id=(SELECT max(id) FROM outbox)",
          state,
        );
        await f.tick();
      }
      assert.deepEqual(f.texts, Array(4).fill("Online"));
      createSchedule(f.store, scope, monitor, recurring, T0, {});
      createSchedule(f.store, scope, "Ordinary task", recurring, T0, {});
      createSchedule(f.store, scope, routine, recurring, T0);
      await f.tick();
      await f.tick();
      assert.equal(f.texts.filter((t) => t === "Online").length, 5);
      assert.equal(f.texts.filter((t) => t === routine).length, 4);
    } finally {
      await f.close();
    }
  }));

test("a zero or malformed Telegram receipt cannot suppress the next report", () =>
  withDir("notify-receipt-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      for (const receipt of [0, null, "invalid", -1, 1.5, [501], 501]) {
        f.receipts(receipt);
        await f.tick();
      }
      await f.tick();
      assert.deepEqual(f.texts, Array(7).fill("Online"));
    } finally {
      await f.close();
    }
  }));

test("every Telegram part needs a valid receipt before suppression", () =>
  withDir("notify-parts-", async (dir) => {
    const f = await fixture(dir, T0);
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      f.answer("[routine]\n" + "x".repeat(4200));
      for (const ids of [
        [501, 0],
        [undefined, 502],
        [503, 504],
      ]) {
        f.receipts(...ids);
        await f.tick();
      }
      await f.tick();
      assert.equal(f.texts.length, 6);
      assert.deepEqual(
        f.store
          .all<{ result: string | null }>(
            "SELECT result FROM outbox ORDER BY id",
          )
          .map((row) => row.result),
        [null, null, "503"],
      );
    } finally {
      await f.close();
    }
  }));

test("a due task waits for preview and still delivers once", () =>
  withDir("notify-", async (dir) => {
    const f = await fixture(dir, T0);
    const gate = join(dir, "resume");
    try {
      createSchedule(f.store, scope, monitor, { cron: "* * * * *" }, T0, {});
      f.answer({ waitFor: gate }, routine);
      await f.open();
      await f.choose(/monitor/, /^Preview$/);
      const preview = f.press(f.button(/Confirm preview/));
      for (let i = 0; i < 200 && !existsSync(gate + ".blocked"); i++)
        await delay(20);
      assert.ok(existsSync(gate + ".blocked"));
      const scheduled = f.tick();
      assert.equal(
        f.store.get<{ state: string }>("select state from agent_runs")?.state,
        "queued",
      );
      writeFileSync(gate, "");
      await Promise.all([preview, scheduled]);
      assert.deepEqual(f.texts, ["Online"]);
      assert.equal(f.store.all("select 1 from agent_runs").length, 1);
    } finally {
      await f.close();
    }
  }));
