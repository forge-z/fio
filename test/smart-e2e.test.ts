import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { InlineKeyboard } from "../src/channels/channel.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import { Relay } from "../src/relay.js";
import {
  createSchedule,
  listSchedules,
  scheduleHistory,
} from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import {
  fakeBot,
  prompts,
  promptText,
  readAgentLog,
  T0,
  TSX,
  withDir,
} from "./helpers.js";

test("Telegram /crons converts a briefing and delivers fresh ACP results for Run now and a scheduled tick", async () =>
  withDir("smart-briefing-", async (dir) => {
    let now = T0;
    const bot = fakeBot(dir);
    bot.agent.args = [
      "--import",
      TSX,
      fileURLToPath(new URL("./fixtures/briefing-agent.ts", import.meta.url)),
    ];
    const store = new Store(join(dir, "fio.sqlite"));
    const scope = { bot: bot.name, chat_id: "42", timezone: "UTC" };
    const chat = { id: 42, type: "private" };
    const from = { id: 42, is_bot: false };
    let serial = 100;
    let update: unknown;
    let keyboard: InlineKeyboard = [];
    let menuId = 0;
    let menuText = "";
    const deliveries: string[] = [];
    const channel = new TelegramChannel({
      botName: bot.name,
      workspace: dir,
      token: "123:fixture",
      allowedUserIds: [42],
      store,
      autoPoll: false,
      fetchImpl: async (input, init) => {
        const ok = (result: unknown) => Response.json({ ok: true, result });
        const url = String(input);
        if (url.includes("/getUpdates")) return ok([update]);
        if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
          const body = JSON.parse(String(init?.body));
          assert.equal(String(body.chat_id), "42");
          const message_id = body.message_id ?? ++serial;
          if (body.reply_markup?.inline_keyboard) {
            keyboard = body.reply_markup.inline_keyboard;
            menuText = body.text;
            menuId = message_id;
          } else deliveries.push(body.text);
          return ok({ message_id, chat });
        }
        return ok(true);
      },
    });
    const relay = new Relay({ bot, store, channel, now: () => now });
    async function poll(payload: object) {
      update = { update_id: ++serial, ...payload };
      await channel.pollOnce();
      await relay.idle();
    }
    const open = () =>
      poll({
        message: {
          message_id: ++serial,
          chat,
          from,
          text: "/crons",
          date: now / 1000,
        },
      });
    async function click(...labels: string[]) {
      for (const label of labels) {
        const button = keyboard.flat().find((b) => b.text === label);
        assert.ok(button, "Missing " + label + " in " + menuText);
        await poll({
          callback_query: {
            id: String(++serial),
            from,
            data: button.callback_data,
            message: {
              message_id: menuId,
              chat,
              from: { id: 123, is_bot: true },
              date: now / 1000,
              text: menuText,
            },
          },
        });
      }
    }
    try {
      const prompt = "Prepare the daily briefing";
      const original = createSchedule(
        store,
        scope,
        prompt,
        { cron: "16 20 * * *" },
        now,
      );
      const file = join(dir, "briefing.txt");
      writeFileSync(file, "Train on time");
      await relay.start();
      await open();
      await click("Dec 12 20:16 · " + prompt, "Convert to agent task");
      assert.deepEqual({ ...listSchedules(store, scope)[0] }, original);
      await click("Confirm conversion");
      assert.deepEqual(
        { ...listSchedules(store, scope)[0] },
        { ...original, kind: "agent" },
      );
      await click("Run now", "Confirm run now");
      assert.deepEqual(deliveries, ["Briefing: Train on time"]);
      assert.equal(listSchedules(store, scope)[0].next_run, original.next_run);
      writeFileSync(file, "Train delayed");
      now = original.next_run;
      await relay.tick();
      await relay.idle();
      assert.deepEqual(deliveries, [
        "Briefing: Train on time",
        "Briefing: Train delayed",
      ]);
      const turns = prompts(dir);
      assert.deepEqual(
        readAgentLog(dir)
          .filter((x) => x.method === "session/new")
          .map((x) => x.params.cwd),
        [dir, dir],
      );
      assert.equal(turns.length, 2);
      assert.notEqual(turns[0].params.sessionId, turns[1].params.sessionId);
      for (const turn of turns) assert.ok(promptText(turn).includes(prompt));
      const history = scheduleHistory(store, scope, original.id).reverse();
      assert.deepEqual(
        history.map((row) => row.trigger),
        ["manual", "scheduled"],
      );
      for (const [i, row] of history.entries()) {
        assert.equal(row.state, "succeeded");
        assert.equal(row.session_id, turns[i].params.sessionId);
        assert.equal(row.result, deliveries[i]);
        assert.ok(row.duration_ms != null && row.duration_ms >= 0);
        assert.equal(JSON.parse(row.usage!).totalTokens, 20);
      }
      await open();
      await click("Dec 13 20:16 · " + prompt, "History");
      for (const result of deliveries)
        assert.ok(menuText.includes(result), menuText);
    } finally {
      await relay.stop();
      store.close();
    }
  }));
