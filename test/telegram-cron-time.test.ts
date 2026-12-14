import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startTime,
  timePicker,
  timingLabel,
  type TimeStep,
} from "../src/channels/telegram-cron-time.js";

function pick(step: TimeStep, text: string) {
  const view = timePicker(JSON.parse(JSON.stringify(step)), "Europe/Rome");
  assert.match(view.text, /Europe\/Rome/);
  const matches = view.rows.flat().filter((button) => button.text === text);
  assert.equal(matches.length, 1, text);
  return matches[0].next;
}

function advance(step: TimeStep, text: string) {
  const next = pick(step, text);
  assert.ok(next !== "back" && "kind" in next);
  assert.deepEqual(pick(next, "Back"), step);
  return next;
}

test("one-time delays and exit use buttons", () => {
  assert.equal(pick(startTime, "Back"), "back");
  const once = advance(startTime, "One time");
  for (const [label, afterMinutes] of [
    ["5 min", 5],
    ["10 min", 10],
    ["30 min", 30],
    ["1 hour", 60],
    ["2 hours", 120],
    ["1 day", 1440],
  ] as const) {
    assert.deepEqual(pick(once, label), { afterMinutes });
    assert.equal(timingLabel({ afterMinutes }), "In " + label);
  }
});

test("daily schedules cover every minute of the day", () => {
  const daily = advance(startTime, "Daily");
  for (let hour = 0; hour < 24; hour++) {
    const hh = String(hour).padStart(2, "0");
    const ranges = advance(daily, hh);
    for (let tens = 0; tens < 6; tens++) {
      const minutes = advance(ranges, `${tens}0–${tens}9`);
      for (let ones = 0; ones < 10; ones++) {
        const mm = `${tens}${ones}`;
        const timing = { cron: `${Number(mm)} ${hour} * * *` };
        assert.deepEqual(pick(minutes, mm), timing);
        assert.equal(timingLabel(timing), `Daily at ${hh}:${mm}`);
      }
    }
  }
});

test("weekdays and each named weekday use cron numbering", () => {
  const weekly = advance(startTime, "Weekly");
  function check(step: TimeStep, field: string, label: string) {
    const minutes = advance(advance(step, "09"), "30–39");
    const timing = { cron: `35 9 * * ${field}` };
    assert.deepEqual(pick(minutes, "35"), timing);
    assert.equal(timingLabel(timing), label + " at 09:35");
  }
  check(advance(startTime, "Weekdays"), "1-5", "Weekdays");
  [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ].forEach((name, index) => {
    check(advance(weekly, name), String(index), "Every " + name);
  });
});

test("the time picker works for both agent tasks and reminders", () => {
  for (const step of [startTime, { kind: "delay" } as const])
    assert.doesNotMatch(timePicker(step, "UTC").text, /remind/i);
});
