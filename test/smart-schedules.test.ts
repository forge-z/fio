import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Store } from "../src/store.js";
import * as s from "../src/schedule/schedules.js";
import { withDir } from "./helpers.js";

const scope = { bot: "a", chat_id: "42", timezone: "UTC" };
const minute = 60000;
function setup(t: TestContext, file = ":memory:") {
  const store = new Store(file);
  t.after(() => store.close());
  return store;
}
test("legacy schedules remain literal until explicitly converted in place", async (t) => {
  await withDir("fio-agent-", async (dir) => {
    const file = join(dir, "db");
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE schedules(id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT, chat_id TEXT, text TEXT, cron TEXT, timezone TEXT, next_run INTEGER, paused INTEGER);
INSERT INTO schedules VALUES(1,'a','42','old',NULL,NULL,60000,1)`);
    db.close();
    const store = setup(t, file);
    const [row] = s.listSchedules(store, scope);
    assert.equal(row.kind, "reminder");
    assert.equal(row.model, null);
    assert.equal(row.effort, null);
    const agent = { model: "vendor/model:1", effort: "low" };
    s.updateSchedule(store, scope, 1, { agent }, 0);
    assert.deepEqual(
      s.listSchedules(store, scope).map((row) => ({ ...row })),
      [{ ...row, kind: "agent", ...agent }],
    );
    s.updateSchedule(store, scope, 1, { agent: {} }, 0);
    assert.deepEqual(
      s.listSchedules(store, scope).map((row) => ({ ...row })),
      [{ ...row, kind: "agent" }],
    );
  });
});
test("explicit agent tool creates a scoped schedule with validated overrides", (t) => {
  const store = setup(t);
  const create = (args: Record<string, unknown>) =>
    s.scheduleAction(store.db, scope, "schedule_agent_create", args, 0);
  const args = {
    prompt: "report",
    afterMinutes: 1,
    model: "v1",
    effort: "high",
  };
  assert.match(create(args), /agent/i);
  assert.match(create({ prompt: "daily", cron: "0 9 * * *" }), /UTC/);
  assert.match(
    s.scheduleAction(store.db, scope, "schedule_list", {}, 0),
    /agent/i,
  );
  for (const arg of [
    { approval: "allowed" },
    { chat_id: "2" },
    { timezone: "UTC" },
    { cron: "* * * * *" },
    { model: null },
    { effort: [] },
    { prompt: " " },
    { model: "-flag" },
    { model: "a".repeat(129) },
    { effort: "x\ny" },
  ])
    assert.throws(() => create({ ...args, ...arg }), s.ScheduleError);
  const rows = s.listSchedules(store, scope);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].model, "v1");
  assert.equal(rows[0].effort, "high");
  assert.equal(rows[1].kind, "agent");
});
test("menu creation requires safe IDs and persists prompt", (t) => {
  const store = setup(t);
  const create = (model: string) =>
    s.createSchedule(store, scope, "report", { afterMinutes: 1 }, 0, { model });
  assert.throws(() => create(" "), s.ScheduleError);
  const row = create("v1");
  assert.equal(row.kind, "agent");
  assert.deepEqual(row, { ...s.listSchedules(store, scope)[0] });
  assert.throws(
    () =>
      s.updateSchedule(store, scope, row.id, { agent: { effort: "a b" } }, 0),
    s.ScheduleError,
  );
});
function due(store: Store, now = minute) {
  s.enqueueDue(store, "a", now, () => true);
}
function once(store: Store) {
  const { id } = s.createSchedule(
    store,
    scope,
    "secret prompt",
    { afterMinutes: 1 },
    0,
    {},
  );
  due(store);
  return id;
}
test("manual runs snapshot choices and coalesce recurring ticks until completion", (t) => {
  const store = setup(t);
  const { id } = s.createSchedule(
    store,
    scope,
    "old",
    { cron: "* * * * *" },
    0,
    { model: "m", effort: "low" },
  );
  s.runScheduleNow(store, scope, id, 1);
  assert.throws(() => s.runScheduleNow(store, scope, id, 2), s.ScheduleError);
  s.updateSchedule(store, scope, id, { text: "new" }, 3);
  s.updateSchedule(store, scope, id, { agent: {} }, 3);
  assert.equal(store.get("SELECT 1 FROM outbox"), undefined);
  assert.equal(s.scheduleHistory(store, scope, id)[0].state, "queued");
  assert.equal(s.claimAgentRun(store, "b", 4), undefined);
  const run = s.claimAgentRun(store, "a", 5, { [id]: 30 })!;
  assert.deepEqual(
    { ...run },
    {
      id: 1,
      schedule_id: id,
      chat_id: "42",
      text: "old",
      model: "m",
      effort: "low",
      timeout_minutes: 30,
    },
  );
  due(store, minute * 10);
  assert.equal(s.listSchedules(store, scope)[0].next_run, minute * 11);
  assert.equal(s.claimAgentRun(store, "a", minute * 10), undefined);
  const history = s.scheduleHistory(store, scope, id);
  assert.equal(history.length, 1);
  assert.equal(history[0].state, "running");
  assert.equal(history[0].trigger, "manual");
});
test("automatic one-shots survive restart queued, never replay interrupted work", async (t) => {
  await withDir("fio-run-", async (dir) => {
    const file = join(dir, "db");
    let store = new Store(file);
    const id = once(store);
    assert.equal(s.listSchedules(store, scope).length, 0);
    assert.equal(store.get("SELECT 1 FROM outbox"), undefined);
    store.close();
    store = new Store(file);
    assert.equal(s.claimAgentRun(store, "a", minute + 2)?.schedule_id, id);
    store.close();
    store = setup(t, file);
    t.after(s.openScheduler(store, "a"));
    assert.equal(s.claimAgentRun(store, "a", minute + 3), undefined);
    const [row] = s.recentAgentHistory(store, scope);
    assert.equal(row.state, "uncertain");
    assert.equal(row.trigger, "scheduled");
    assert.equal(row.schedule_id, id);
    assert.deepEqual(s.recentAgentHistory(store, { ...scope, bot: "b" }), []);
    assert.deepEqual(
      s.scheduleHistory(store, { ...scope, chat_id: "99" }, id),
      [],
    );
  });
});
test("completion commits delivery and run history once, preserving pre-conversion history", (t) => {
  const store = setup(t);
  const { id } = s.createSchedule(
    store,
    scope,
    "secret prompt",
    { afterMinutes: 1 },
    0,
  );
  s.runScheduleNow(store, scope, id, 1);
  store.run("UPDATE outbox SET state='sent'");
  s.updateSchedule(store, scope, id, { agent: {} }, 2);
  s.runScheduleNow(store, scope, id, 3);
  const run = s.claimAgentRun(store, "a", 5)!;
  const outcome = {
    result: "NOTHING new",
    usage: { totalTokens: 25 },
    sessionId: "session",
  };
  assert.equal(s.finishAgentRun(store, "b", run, 9, outcome), false);
  assert.equal(
    s.finishAgentRun(store, "a", { ...run, chat_id: "99" }, 9, outcome),
    false,
  );
  store.db.exec(
    "CREATE TRIGGER broken BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'full'); END",
  );
  assert.throws(() => s.finishAgentRun(store, "a", run, 9, outcome), /full/);
  assert.equal(s.scheduleHistory(store, scope, id)[0].state, "running");
  store.db.exec("DROP TRIGGER broken");
  assert.equal(s.finishAgentRun(store, "a", run, 10, outcome), true);
  assert.equal(s.finishAgentRun(store, "a", run, 11, outcome), false);
  assert.deepEqual(
    store
      .all<{ text: string }>("SELECT text FROM outbox WHERE state='pending'")
      .map((row) => row.text),
    ["NOTHING new"],
  );
  const history = s.scheduleHistory(store, scope, id);
  assert.deepEqual(
    history.map((row) => row.state),
    ["succeeded", "sent"],
  );
  assert.deepEqual(
    { ...history[0] },
    {
      run_id: run.id,
      state: "succeeded",
      delivery: "pending",
      schedule_id: id,
      trigger: "manual",
      created_at: 3,
      updated_at: 10,
      duration_ms: 5,
      result: outcome.result,
      usage: JSON.stringify(outcome.usage),
      session_id: "session",
      error: null,
    },
  );
  assert.throws(() => s.runScheduleNow(store, scope, id, 12), s.ScheduleError);
});
for (const [result, error, state] of [
  [" NOTHING\n", undefined, "silent"],
  ["nothing", undefined, "succeeded"],
  ["   ", undefined, "failed"],
  ["NOTHING", "private error", "failed"],
] as const)
  test(`completion of ${JSON.stringify(result)} with error=${!!error} is ${state}`, (t) => {
    const store = setup(t);
    once(store);
    const run = s.claimAgentRun(store, "a", minute)!;
    s.finishAgentRun(store, "a", run, minute + 10, { result, error });
    const [row] = s.recentAgentHistory(store, scope);
    assert.equal(row.state, state);
    const delivery = store.get<{ text: string }>("SELECT text FROM outbox");
    if (state === "failed") {
      assert.match(delivery!.text, /failed/i);
      assert.doesNotMatch(delivery!.text, /private|secret|NOTHING/);
      assert.ok(row.error);
      if (error) assert.equal(row.error, error);
    } else if (state === "silent") {
      assert.equal(delivery, undefined);
      assert.equal(row.delivery, null);
      assert.equal(row.result, null);
      assert.equal(row.error, null);
    } else assert.equal(delivery?.text, result);
  });

test("agent task errors explain overdue timing and outstanding work", (t) => {
  const store = setup(t);
  const { id } = s.createSchedule(
    store,
    scope,
    "report",
    { afterMinutes: 1 },
    0,
    {},
  );
  assert.throws(
    () => s.runScheduleNow(store, scope, id, minute),
    /agent task.*due/i,
  );
  s.updateSchedule(store, scope, id, { paused: true }, minute);
  assert.throws(
    () => s.updateSchedule(store, scope, id, { paused: false }, minute),
    /overdue agent task/i,
  );
  s.runScheduleNow(store, scope, id, minute);
  assert.throws(
    () => s.runScheduleNow(store, scope, id, minute),
    /run.*queued/i,
  );
  assert.match(
    s.scheduleAction(store.db, scope, "schedule_cancel", { id }, minute),
    /queued.*may still run/i,
  );
});
