import assert from "node:assert/strict";
import type { SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { AutomaticMemory } from "../src/memory/automatic.js";
import {
  createSchedule,
  recentAgentHistory,
  runScheduleNow,
} from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, harness, T0, withDir } from "./helpers.js";

const DAY = 86_400_000;

test("handoff and /status query plans use indexes without temporary sorting", () => {
  const store = new Store(":memory:");
  const memory = new AutomaticMemory(
    store,
    "bot",
    () => T0,
    "UTC",
    assert.fail,
  );
  try {
    const get = store.get.bind(store);
    const plans: Array<{ sql: string; details: unknown[] }> = [];
    store.get = <T>(sql: string, ...args: SQLInputValue[]) => {
      plans.push({
        sql,
        details: store.db
          .prepare("EXPLAIN QUERY PLAN " + sql)
          .all(...args)
          .map((row) => row.detail),
      });
      return get<T>(sql, ...args);
    };
    store.activeSession("bot", "42");
    store.preferences("bot", "42");
    store.bindHarness("bot", "profile");
    store.activeSession("bot", "42");
    store.preferences("bot", "42");
    store.latestHandoff("bot", "42", 0);
    store.lastTurn("bot", "42", "session");
    memory.status({ channel: "telegram", chatId: "42", senderId: "42" });
    assert.equal(plans.length, 8);
    for (const { sql, details } of plans) {
      assert.ok(details.length, sql);
      assert.doesNotMatch(details.join("\n"), /\bSCAN\b|TEMP B-TREE/i, sql);
    }
  } finally {
    memory.close();
    store.close();
  }
});

test("pruning is bot-scoped, uses strict time cutoffs and leaves active work untouched", () => {
  const store = new Store(":memory:");
  try {
    const cutoff30 = T0 - 30 * DAY;
    const cutoff90 = T0 - 90 * DAY;
    const times = (cutoff: number) =>
      [
        ["bot", "expired", cutoff - 1],
        ["bot", "boundary", cutoff],
        ["bot", "recent", cutoff + 1],
        ["other", "other", cutoff - 1],
      ] as const;
    for (const [bot, chat, at] of times(cutoff30))
      store.markInbound(bot, chat, "one", at);
    for (const [bot, chat, at] of times(cutoff90))
      store.run(
        "INSERT INTO turns(bot,chat_id,kind,started_at,duration_ms,prompt_chars,reply_chars) VALUES(?,?,'turn',?,0,0,0)",
        bot,
        chat,
        at,
      );
    for (const [bot, chat, at] of times(cutoff30)) {
      store.run(
        "INSERT INTO outbox(bot,chat_id,text,state,created_at,updated_at) VALUES(?,?,'text','sent',0,?)",
        bot,
        chat,
        at,
      );
      store.run(
        "INSERT INTO approvals(bot,chat_id,session_id,title,options,state,created_at,resolved_at) VALUES(?,?,'session','title','[]','selected',0,?)",
        bot,
        chat,
        at,
      );
    }
    store.run(
      "INSERT INTO approvals(bot,chat_id,session_id,title,options,state,created_at) VALUES('bot','old-fallback','session','title','[]','expired',?),('bot','boundary-fallback','session','title','[]','expired',?),('bot','pending','session','title','[]','pending',0)",
      cutoff30 - 1,
      cutoff30,
    );
    for (const [bot, chat, at] of times(cutoff90))
      store.run(
        "INSERT INTO agent_runs(bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at) VALUES(?,?,1,'text','manual','succeeded',0,?)",
        bot,
        chat,
        at,
      );
    store.run(
      "INSERT INTO agent_runs(bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at) VALUES('bot','queued',1,'text','manual','queued',0,0),('bot','running',2,'text','manual','running',0,0)",
    );
    store.run(
      "INSERT INTO outbox(bot,chat_id,text,state,created_at,updated_at) VALUES('bot','pending','text','pending',0,0),('bot','sending','text','sending',0,0)",
    );

    const kept = (table: string) =>
      store
        .all<{ chat_id: string }>("SELECT chat_id FROM " + table)
        .map(({ chat_id }) => chat_id)
        .sort();
    store.pruneHistory("bot", T0);
    assert.deepEqual(kept("inbound"), ["boundary", "other", "recent"]);
    assert.deepEqual(kept("turns"), ["boundary", "other", "recent"]);
    assert.deepEqual(kept("outbox"), [
      "boundary",
      "other",
      "pending",
      "recent",
      "sending",
    ]);
    assert.deepEqual(kept("approvals"), [
      "boundary",
      "boundary-fallback",
      "other",
      "pending",
      "recent",
    ]);
    assert.deepEqual(kept("agent_runs"), [
      "boundary",
      "other",
      "queued",
      "recent",
      "running",
    ]);
    store.pruneHistory("unseen-bot", T0);
    assert.deepEqual(kept("inbound"), ["boundary", "other", "recent"]);
  } finally {
    store.close();
  }
});

test("new schedule runs cannot reuse a pruned run ID held by a retained delivery", () => {
  const store = new Store(":memory:");
  try {
    const scope = { bot: "bot", chat_id: "42", timezone: "UTC" };
    const task = createSchedule(
      store,
      scope,
      "work",
      { afterMinutes: 10 },
      T0,
      {},
    );
    const expired = T0 - 91 * DAY;
    store.run(
      "INSERT INTO agent_runs(id,bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at) VALUES(1,'bot','42',?,'work','manual','succeeded',?,?)",
      task.id,
      expired,
      expired,
    );
    store.run(
      "INSERT INTO outbox(bot,chat_id,schedule_id,agent_run_id,text,state,created_at,updated_at) VALUES('bot','42',?,1,'old delivery','sent',?,?)",
      task.id,
      expired,
      T0,
    );
    store.pruneHistory(scope.bot, T0);
    assert.deepEqual(recentAgentHistory(store, scope), []);
    runScheduleNow(store, scope, task.id, T0);
    const [run] = recentAgentHistory(store, scope);
    assert.ok(run && run.run_id > 1);
    assert.equal(run.delivery, null);
    assert.equal(
      store.get<{ agent_run_id: number }>("SELECT agent_run_id FROM outbox")
        ?.agent_run_id,
      1,
    );
  } finally {
    store.close();
  }
});

test("Relay prunes on startup and every hour, including on a non-Telegram channel", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await withDir("fio-history-cleanup-", async (dir) => {
    const bot = fakeBot(dir, { channel: { type: "console" } });
    const store = new Store(":memory:");
    const clock = { now: T0 };
    const cutoff = T0 - 30 * DAY;
    store.markInbound(bot.name, "console", "startup", cutoff - 1);
    store.markInbound(bot.name, "console", "hourly", cutoff);
    const h = await harness(dir, bot, { store, clock });
    try {
      const ids = () =>
        store
          .all<{ message_id: string }>("SELECT message_id FROM inbound")
          .map((row) => row.message_id);
      assert.deepEqual(ids(), ["hourly"]);
      clock.now += 60 * 60_000;
      t.mock.timers.tick(60 * 60_000);
      assert.deepEqual(ids(), []);
    } finally {
      await h.close();
      store.close();
    }
  });
});
