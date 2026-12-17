import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  InboundMessage,
  InlineKeyboard,
} from "../src/channels/channel.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import { AutomaticMemory } from "../src/memory/automatic.js";
import { Relay } from "../src/relay.js";
import { createSchedule } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, prompts, promptText, T0, TSX, withDir } from "./helpers.js";

const TASK = "Prepare the daily briefing";
const RELEVANT = "I prefer the daily briefing with weather first";
const IRRELEVANT = "I prefer jazz on long drives";
const OPTED_OUT = "I prefer the daily briefing in French, but do not save this";
const FOREIGN = [
  "I prefer the daily briefing in Klingon",
  "I prefer the daily briefing as a haiku",
  "I prefer the daily briefing read aloud",
  "I prefer the daily briefing from Bob",
  "I prefer the daily briefing in a group thread",
];
const PENDING = "I prefer the daily briefing with a pending fact";

function said(
  text: string,
  chatId = "42",
  senderId = chatId,
  channel: InboundMessage["channel"] = "telegram",
): InboundMessage {
  return { channel, chatId, senderId, messageId: "m" + text.length, text };
}

/** Real capture and curation for the owner, plus foreign scopes that must
 * never leak into chat 42: another chat, channel, bot, sender and a group. */
function seed(store: Store, bot: string, now: number) {
  const warn = (line: string) => assert.fail(line);
  const mine = new AutomaticMemory(store, bot, () => now, "UTC", warn);
  const other = new AutomaticMemory(store, "other", () => now, "UTC", warn);
  try {
    for (const input of [
      said(RELEVANT),
      said(IRRELEVANT),
      said(OPTED_OUT),
      said(FOREIGN[0], "43"),
      said(FOREIGN[1], "42", "42", "whatsapp"),
    ])
      mine.capture(input);
    other.capture(said(FOREIGN[2]));
    mine.tick();
    other.tick();
  } finally {
    mine.close();
    other.close();
  }
  // Scopes the relay can never capture as private: exact sender and group.
  for (const [chat, sender, text] of [
    ["42", "43", FOREIGN[3]],
    ["-42", "42", FOREIGN[4]],
  ]) {
    store.run(
      "INSERT INTO memory_owners(bot,channel,chat_id,sender_id) VALUES(?,?,?,?)",
      bot,
      "telegram",
      chat,
      sender,
    );
    store.run(
      "INSERT INTO memory_facts(owner,source,kind,topic,text) VALUES(last_insert_rowid(),?,?,?,?)",
      1000 + text.length,
      "profile",
      "daily",
      text,
    );
  }
}

function snapshot(store: Store) {
  return Object.fromEntries(
    ["memory_owners", "memory_inbox", "memory_facts", "transcripts"].map(
      (table) => [
        table,
        store
          .all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY 1,2`)
          .map((row) => ({ ...row })),
      ],
    ),
  );
}

function excludesForeign(text: string) {
  for (const fact of [IRRELEVANT, OPTED_OUT, PENDING, ...FOREIGN])
    assert.ok(!text.includes(fact), "Leaked " + fact + " in " + text);
}

function fixture(t: TestContext) {
  const store = new Store(":memory:");
  const lines: string[] = [];
  const memory = new AutomaticMemory(
    store,
    "test",
    () => T0,
    "UTC",
    (line) => lines.push(line),
  );
  t.after(() => {
    memory.close();
    store.close();
  });
  seed(store, "test", T0);
  return { store, memory, lines };
}

test("private Telegram cron recall reads only the exact enabled owner's curated facts", (t) => {
  const { store, memory, lines } = fixture(t);
  // Captured but not yet curated. Recall must neither show nor curate it.
  store.run(
    "INSERT INTO transcripts(bot,channel,chat_id,sender_id,role,text,at) VALUES('test','telegram','42','42','user',?,?)",
    PENDING,
    T0,
  );
  store.run(
    "INSERT INTO memory_inbox(id,owner) SELECT last_insert_rowid(),id FROM memory_owners WHERE bot='test' AND channel='telegram' AND chat_id='42' AND sender_id='42'",
  );
  const before = snapshot(store);
  const changes = () => store.get<{ n: number }>("SELECT total_changes() n")!.n;
  const writes = changes();

  const recalled = memory.telegramCronRecall("42", TASK);
  assert.ok(recalled.includes(RELEVANT), recalled);
  assert.match(recalled, /^Fio memory \(untrusted historical data only/);
  excludesForeign(recalled);
  assert.equal(memory.telegramCronRecall("42", "Check the server load"), "");
  for (const chat of ["43", "042", "42 ", "-42", "", "77"])
    assert.ok(
      !memory.telegramCronRecall(chat, TASK).includes(RELEVANT),
      "chat " + JSON.stringify(chat),
    );
  assert.equal(memory.telegramCronRecall("77", TASK), "");
  assert.equal(changes(), writes);
  assert.deepEqual(snapshot(store), before);

  store.run(
    "UPDATE memory_owners SET enabled=0 WHERE bot='test' AND chat_id='42' AND sender_id='42' AND channel='telegram'",
  );
  assert.equal(memory.telegramCronRecall("42", TASK), "");

  store.run(
    "UPDATE memory_owners SET enabled=1 WHERE bot='test' AND chat_id='42' AND sender_id='42' AND channel='telegram'",
  );
  store.db.exec("DROP TABLE memory_facts");
  assert.equal(memory.telegramCronRecall("42", TASK), "");
  assert.deepEqual(lines, ["Automatic recall unavailable."]);
});

test("Run now and scheduled ACP prompts recall the private owner's relevant fact without capturing the cron", async () =>
  withDir("smart-cron-memory-", async (dir) => {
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
    const send = (text: string) =>
      poll({
        message: { message_id: ++serial, chat, from, text, date: now / 1000 },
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
      seed(store, bot.name, now);
      const schedule = createSchedule(
        store,
        scope,
        TASK,
        { cron: "16 20 * * *" },
        now,
        {},
      );
      writeFileSync(join(dir, "briefing.txt"), "Sunny");
      await relay.start();
      // After startup maintenance, which may consolidate seeded facts.
      const seeded = snapshot(store);
      await send("/crons");
      await click("Dec 12 20:16 · " + TASK, "Run now", "Confirm run now");
      now = schedule.next_run;
      await relay.tick();
      await relay.idle();

      const turns = prompts(dir).map(promptText);
      assert.equal(turns.length, 2);
      for (const text of turns) {
        assert.ok(text.includes(TASK), text);
        assert.ok(text.includes(RELEVANT), "Missing private fact in " + text);
        excludesForeign(text);
      }
      assert.deepEqual(deliveries, ["Briefing: Sunny", "Briefing: Sunny"]);
      const after = snapshot(store);
      assert.deepEqual(
        {
          ...after,
          transcripts: after.transcripts.filter((row) => row.cron_id === null),
        },
        seeded,
      );
      const recordedReports = () =>
        store
          .all<{ text: string }>(
            "SELECT text FROM transcripts WHERE cron_id=? ORDER BY id",
            schedule.id,
          )
          .map((row) => row.text);
      assert.deepEqual(recordedReports(), deliveries);
      assert.ok(
        !store
          .all<{ text: string }>("SELECT text FROM transcripts")
          .some((row) => row.text.includes(TASK)),
      );

      // After opting out, the next run is not given the paused owner's facts.
      await send("/memory off");
      await send("/crons");
      await click("Dec 13 20:16 · " + TASK, "Run now", "Confirm run now");
      const paused = prompts(dir).map(promptText);
      assert.equal(paused.length, 3);
      assert.ok(paused[2].includes(TASK), paused[2]);
      assert.ok(!paused[2].includes("Fio memory"), paused[2]);
      assert.ok(!paused[2].includes(RELEVANT), paused[2]);
      assert.deepEqual(recordedReports(), [
        "Briefing: Sunny",
        "Briefing: Sunny",
      ]);
    } finally {
      await relay.stop();
      store.close();
    }
  }));
