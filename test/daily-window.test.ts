import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { planWindow } from "../src/schedule/daily-window.js";
import * as s from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";

const grid = "07:00-22:00/30m";
const minute = 60_000;
const start = Date.parse("2026-05-01T06:59Z");
const scope = { bot: "a", chat_id: "42", timezone: "UTC" };
const allowed = (id: string) => id === scope.chat_id;
const telegram = { botId: "123", allowed };

test("inclusive civil grids bound totals, carry past midnight, and reject unaligned, wrapping or implicit budgets", () => {
  const full = planWindow(grid, 31, "UTC", start)!;
  assert.equal(full.slots.length, 31);
  assert.equal(full.slots[0], start + minute);
  assert.equal(full.slots.at(-1), Date.parse("2026-05-01T22:00Z"));
  assert.equal(full.expires, Date.parse("2026-05-01T22:01Z"));
  assert.equal(
    planWindow(grid, 31, "UTC", start + minute)!.slots.at(-1),
    Date.parse("2026-05-02T07:00Z"),
  );
  assert.equal(planWindow(grid, 930, "UTC", start)!.slots.length, 930);
  for (const n of [0, -1, NaN, 1.5, 931])
    assert.equal(planWindow(grid, n, "UTC", start), undefined);
  for (const clock of [
    "07:00-10:00/10m",
    "00:00-24:00/30m",
    "23:00-01:00/30m",
    "07:00-07:00/30m",
    "07:00-08:30/60m",
  ])
    assert.equal(planWindow(clock, 1, "UTC", start), undefined);
  assert.equal(planWindow("07:00-09:00/120m", 61, "UTC", start), undefined);
  assert.equal(planWindow(grid, 32, "UTC", start, true), undefined);
  assert.equal(planWindow(grid, 31, "UTC", start + minute, true), undefined);
});

test("skip spring gaps, choose only the first fold occurrence and support fractional offsets", () => {
  const zone = "America/New_York";
  const slots = (iso: string) =>
    planWindow("01:00-03:30/30m", 4, zone, Date.parse(iso))!.slots.map((at) =>
      new Date(at).toISOString().slice(11, 16),
    );
  assert.deepEqual(slots("2026-03-08T05:00Z"), [
    "06:00",
    "06:30",
    "07:00",
    "07:30",
  ]);
  assert.deepEqual(slots("2026-11-01T04:00Z"), [
    "05:00",
    "05:30",
    "07:00",
    "07:30",
  ]);
  assert.deepEqual(slots("2026-11-01T05:45Z"), [
    "07:00",
    "07:30",
    "08:00",
    "08:30",
  ]);
  assert.equal(
    planWindow(grid, 1, "Asia/Kathmandu", Date.parse("2026-05-01T00:00Z"))!
      .slots[0],
    Date.parse("2026-05-01T01:15Z"),
  );
});

function fixture(t: TestContext, total: number, watch = false) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const release = s.openScheduler(store, scope.bot, telegram);
  const plan = planWindow(grid, total, "UTC", start, watch)!;
  const approve = () =>
    s.approveWindow(store, scope, telegram.botId, plan, "Synthetic", start);
  const row = approve();
  const claim = (minutes: number) =>
    s.claimWindow(
      store,
      scope.bot,
      telegram.botId,
      start + minutes * minute,
      allowed,
    );
  const remaining = () =>
    s.listSchedules(store, scope)[0]?.window?.slots.length;
  return { store, release, plan, approve, row, claim, remaining };
}

test("missed slots are spent atomically; restart cannot replay a claim, even within the same minute", (t) => {
  const { store, release, row, claim, remaining } = fixture(t, 5);
  assert.throws(
    () => s.runScheduleNow(store, scope, row.id, start),
    s.ScheduleError,
  );
  assert.throws(
    () => s.updateSchedule(store, scope, row.id, { text: "changed" }, start),
    s.ScheduleError,
  );
  assert.deepEqual(s.listSchedules(store, { ...scope, chat_id: "100" }), []);
  assert.deepEqual(s.listSchedules(store, { ...scope, bot: "b" }), []);
  s.enqueueDue(store, "a", start + minute, allowed);
  assert.equal(s.claimAgentRun(store, "a", start + minute), undefined);
  assert.equal(claim(2), undefined);
  assert.equal(remaining(), 4);
  store.db.exec(
    "CREATE TRIGGER broken BEFORE INSERT ON agent_runs BEGIN SELECT RAISE(ABORT,'rollback'); END",
  );
  assert.throws(() => claim(61), /rollback/);
  assert.equal(remaining(), 4);
  store.db.exec("DROP TRIGGER broken");
  const run = claim(61.5)!;
  assert.equal(run.windowBotId, telegram.botId);
  assert.equal(remaining(), 2);
  release();
  t.after(s.openScheduler(store, "a", telegram));
  assert.equal(claim(61.5), undefined);
  assert.equal(s.recentAgentHistory(store, scope)[0].state, "uncertain");
  assert.equal(claim(122), undefined);
  assert.equal(remaining(), undefined);
});

test("one watch coalesces only new in-scope failures; missed checks cost slots, not notices", (t) => {
  const { store, approve, release, row, claim, remaining } = fixture(
    t,
    8,
    true,
  );
  t.after(release);
  assert.throws(approve, /one delivery watch/);
  const fail = (at: number, bot = "a", chat = "42", schedule = 333) => {
    const id = store.enqueue(bot, chat, "private", undefined, at, schedule);
    store.run("UPDATE outbox SET state='sending' WHERE id=?", id);
    store.run("UPDATE outbox SET state='uncertain' WHERE id=?", id);
  };
  const notices = () =>
    store.all<{ text: string }>(
      "SELECT text FROM outbox WHERE schedule_id=?",
      row.id,
    );
  fail(start - 1);
  fail(start + 1, "b");
  fail(start + 1, "a", "100");
  fail(start + 1, "a", "42", 0);
  assert.equal(claim(1), undefined);
  assert.equal(notices().length, 0);
  fail(start + 2 * minute);
  fail(start + 3 * minute);
  assert.equal(claim(32), undefined);
  assert.equal(remaining(), 6);
  assert.equal(notices().length, 0);
  for (const n of [61, 91, 121]) {
    assert.equal(claim(n), undefined);
    store.run("UPDATE outbox SET state='sent' WHERE schedule_id=?", row.id);
    fail(start + (n + 1) * minute);
  }
  assert.deepEqual(
    notices().map((x) => x.text),
    Array(3).fill(s.deliveryNotice),
  );
  assert.equal(remaining(), undefined);
  assert.equal(store.get("SELECT 1 FROM agent_runs"), undefined);
});

test("revoking access removes a window, and changing bot identity blocks pending window reports", (t) => {
  const { store, release, claim, remaining } = fixture(t, 3);
  const run = claim(1)!;
  s.finishAgentRun(store, "a", run, start + minute, {
    result: "Synthetic report",
  });
  assert.equal(
    s.claimWindow(store, "a", telegram.botId, start + 31 * minute, () => false),
    undefined,
  );
  assert.equal(remaining(), undefined);
  release();
  t.after(s.openScheduler(store, "a", { ...telegram, botId: "456" }));
  assert.equal(s.recentAgentHistory(store, scope)[0].delivery, "failed");
});

test("only a successful scheduled report counts; pausing clears evidence without renewing the deadline", (t) => {
  const { store, release, claim, row, plan } = fixture(t, 4, true);
  t.after(release);
  const failReport = (at: number, success: boolean) => {
    s.createSchedule(
      store,
      scope,
      "Synthetic",
      { afterMinutes: 1 },
      at - minute,
      {},
    );
    s.enqueueDue(store, scope.bot, at, allowed);
    const run = s.claimAgentRun(store, scope.bot, at)!;
    s.finishAgentRun(
      store,
      scope.bot,
      run,
      at,
      success ? { result: "Private report" } : { error: "Tool problem" },
    );
    store.run("UPDATE outbox SET state='sending' WHERE agent_run_id=?", run.id);
    store.run("UPDATE outbox SET state='failed' WHERE agent_run_id=?", run.id);
  };
  failReport(start + 1, false);
  claim(1);
  failReport(start + 2 * minute, true);
  const paused = s.pauseWindow(store, scope, row.id, true, start + 3 * minute);
  failReport(start + 4 * minute, true);
  const resumed = s.pauseWindow(
    store,
    scope,
    paused.id,
    false,
    start + 5 * minute,
  );
  assert.equal(resumed.window!.expires, plan.expires);
  claim(31);
  assert.equal(
    store.get("SELECT 1 FROM outbox WHERE schedule_id=?", row.id),
    undefined,
  );
  failReport(start + 32 * minute, true);
  claim(61);
  assert.equal(
    store.get<{ text: string }>(
      "SELECT text FROM outbox WHERE schedule_id=?",
      row.id,
    )?.text,
    s.deliveryNotice,
  );
});
