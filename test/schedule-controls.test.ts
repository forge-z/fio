import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Store, transaction } from "../src/store.js";
import * as controls from "../src/schedule/schedules.js";
import { withDir } from "./helpers.js";

const scope = { bot: "a", chat_id: "42", timezone: "America/Sao_Paulo" };
const minute = 60000;
function setup(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  return store;
}

test("existing reminders migrate active and retain their pause across restart", async () => {
  await withDir("fio-reminders-", async (dir) => {
    const file = join(dir, "test.sqlite");
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE schedules(id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT, chat_id TEXT, text TEXT, cron TEXT, timezone TEXT, next_run INTEGER);
    INSERT INTO schedules VALUES(1,'a','42','old',NULL,NULL,60000)`);
    db.close();
    for (const paused of [0, 1]) {
      const store = new Store(file);
      try {
        assert.equal(
          store.get<{ paused: number }>("SELECT * FROM schedules WHERE id=1")
            ?.paused,
          paused,
        );
        store.run("UPDATE schedules SET paused=1");
        assert.throws(
          () => store.run("UPDATE schedules SET paused=2"),
          /CHECK/,
        );
      } finally {
        store.close();
      }
    }
  });
});

test("a pending manual send cannot consume the automatic one-shot", (t) => {
  const store = setup(t);
  controls.cronCommand(store.db, scope, "once 1 auto", 0);
  store.enqueue("a", "42", "manual", undefined, 0, 1);
  controls.enqueueDue(store, "a", minute, () => true);
  assert.ok(store.get("SELECT 1 FROM schedules WHERE id=1"));
  store.run("UPDATE outbox SET state='sent'");
  controls.enqueueDue(store, "a", minute, () => true);
  assert.ok(
    store.get("SELECT 1 FROM outbox WHERE text='auto' AND state='pending'"),
  );
  assert.equal(store.get("SELECT 1 FROM schedules"), undefined);
});

test("pause skips due processing and overdue one-shots require a new time", (t) => {
  const store = setup(t);
  const { id } = transaction(store.db, () =>
    controls.createSchedule(store, scope, "one", { afterMinutes: 1 }, 0),
  );
  controls.updateSchedule(store, scope, id, { paused: true }, 0);
  controls.enqueueDue(store, "a", minute, () => true);
  assert.equal(store.get("SELECT 1 FROM outbox"), undefined);
  assert.match(
    controls.cronCommand(store.db, scope, "list", minute),
    /paused/i,
  );
  assert.throws(
    () => controls.updateSchedule(store, scope, id, { paused: false }, minute),
    /time/i,
  );
  assert.equal(
    controls.updateSchedule(
      store,
      scope,
      id,
      { timing: { afterMinutes: 2 } },
      minute,
    ).paused,
    1,
  );
  assert.equal(
    controls.updateSchedule(store, scope, id, { paused: false }, minute)
      .next_run,
    3 * minute,
  );
});

test("editing validates text and timing and resume computes a fresh local cron occurrence", (t) => {
  const store = setup(t);
  const row = controls.createSchedule(
    store,
    scope,
    "old",
    { afterMinutes: 1 },
    0,
  );
  for (const change of [
    { text: " " },
    { text: "x".repeat(1001) },
    { timing: { afterMinutes: 0 } },
    { timing: { cron: "H * * * *" } },
  ]) {
    assert.throws(
      () => controls.updateSchedule(store, scope, row.id, change, 0),
      controls.ScheduleError,
    );
  }
  assert.deepEqual(
    controls.listSchedules(store, scope).map((row) => ({ ...row })),
    [{ ...row }],
  );
  controls.updateSchedule(store, scope, row.id, { text: "new" }, 0);
  controls.updateSchedule(
    store,
    scope,
    row.id,
    { timing: { cron: "0 9 * * *" } },
    0,
  );
  controls.updateSchedule(store, scope, row.id, { paused: true }, 0);
  const resumed = controls.updateSchedule(
    store,
    scope,
    row.id,
    { paused: false },
    Date.UTC(2026, 0, 1, 14),
  );
  assert.equal(resumed.text, "new");
  assert.equal(resumed.timezone, scope.timezone);
  assert.equal(resumed.next_run, Date.UTC(2026, 0, 2, 12));
});

test("manual runs preserve paused state and timing, refuse duplicates and leave due work to the scheduler", (t) => {
  const store = setup(t);
  const { id } = controls.createSchedule(
    store,
    scope,
    "hello",
    { afterMinutes: 1 },
    0,
  );
  assert.throws(
    () => controls.runScheduleNow(store, scope, id, minute),
    controls.ScheduleError,
  );
  const paused = controls.updateSchedule(store, scope, id, { paused: true }, 0);
  transaction(store.db, () => controls.runScheduleNow(store, scope, id, 0));
  assert.ok(
    store.get(
      "SELECT 1 FROM outbox WHERE text='hello' AND channel='telegram' AND schedule_id=? AND state='pending'",
      id,
    ),
  );
  for (const state of ["pending", "sending"]) {
    store.run("UPDATE outbox SET state=?", state);
    assert.throws(
      () => controls.runScheduleNow(store, scope, id, 0),
      controls.ScheduleError,
    );
  }
  assert.deepEqual(
    controls.listSchedules(store, scope).map((row) => ({ ...row })),
    [{ ...paused }],
  );
});

test("operations isolate bot and chat, exposing only eight recent delivery statuses", (t) => {
  const store = setup(t);
  const { id } = controls.createSchedule(
    store,
    scope,
    "hello",
    { afterMinutes: 1 },
    0,
  );
  for (let i = 0; i < 10; i++)
    store.enqueue("a", "42", "hello", undefined, i, id);
  for (const other of [
    { ...scope, bot: "b" },
    { ...scope, chat_id: "43" },
  ]) {
    assert.deepEqual(controls.listSchedules(store, other), []);
    assert.throws(
      () => controls.updateSchedule(store, other, id, { text: "oops" }, 0),
      controls.ScheduleError,
    );
    assert.throws(
      () => controls.runScheduleNow(store, other, id, 0),
      controls.ScheduleError,
    );
    assert.deepEqual(controls.scheduleHistory(store, other, id), []);
    store.enqueue(other.bot, other.chat_id, "private", undefined, 10, id);
  }
  const history = controls.scheduleHistory(store, scope, id);
  assert.deepEqual(
    history.map((row) => row.created_at),
    [9, 8, 7, 6, 5, 4, 3, 2],
  );
  assert.deepEqual(
    { ...history[0] },
    { state: "pending", created_at: 9, updated_at: 9 },
  );
});
