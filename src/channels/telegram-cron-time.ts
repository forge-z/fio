import type { Timing } from "../schedule/schedules.js";

type Days = "*" | "1-5" | number;
export type TimeStep =
  | { kind: "start" | "delay" | "weekday" }
  | { kind: "hour"; days: Days }
  | { kind: "range"; days: Days; hour: number }
  | { kind: "minute"; days: Days; hour: number; tens: number };

export const startTime: TimeStep = { kind: "start" };
const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const pad = (n: number) => String(n).padStart(2, "0");

function recurrence(days: Days) {
  if (days === "*") return "Daily";
  if (days === "1-5") return "Weekdays";
  return "Every " + weekdays[days];
}

function delay(minutes: number) {
  if (minutes === 1440) return "1 day";
  if (minutes === 60) return "1 hour";
  if (minutes % 60 === 0) return minutes / 60 + " hours";
  return minutes + " min";
}

export function timingLabel(timing: Timing): string {
  if ("afterMinutes" in timing) return "In " + delay(timing.afterMinutes);
  const match = /^(\d+) (\d+) \* \* (\*|1-5|[0-6])$/.exec(timing.cron);
  if (!match) return timing.cron;
  const [, minute, hour, days] = match;
  const name = recurrence(days === "*" || days === "1-5" ? days : Number(days));
  return `${name} at ${pad(Number(hour))}:${pad(Number(minute))}`;
}

type Button = { text: string; next: TimeStep | Timing | "back" };
function button(text: string, next: Button["next"]): Button {
  return { text, next };
}

export function timePicker(step: TimeStep, timezone: string) {
  function view(
    prompt: string,
    back: TimeStep | "back",
    columns: number,
    buttons: Button[],
  ) {
    const rows: Button[][] = [];
    for (let i = 0; i < buttons.length; i += columns)
      rows.push(buttons.slice(i, i + columns));
    rows.push([button("Back", back)]);
    return { text: `${prompt}\nTime zone: ${timezone}`, rows };
  }
  switch (step.kind) {
    case "start":
      return view("How often should this run?", "back", 2, [
        button("One time", { kind: "delay" }),
        button("Daily", { kind: "hour", days: "*" }),
        button("Weekdays", { kind: "hour", days: "1-5" }),
        button("Weekly", { kind: "weekday" }),
      ]);
    case "delay":
      return view(
        "How long from now?",
        startTime,
        3,
        [5, 10, 30, 60, 120, 1440].map((afterMinutes) =>
          button(delay(afterMinutes), { afterMinutes }),
        ),
      );
    case "weekday":
      return view(
        "Which day each week?",
        startTime,
        2,
        weekdays.map((day, days) => button(day, { kind: "hour", days })),
      );
    case "hour": {
      const { days } = step;
      return view(
        `${recurrence(days)} · Choose the hour (24-hour clock).`,
        typeof days === "number" ? { kind: "weekday" } : startTime,
        6,
        Array.from({ length: 24 }, (_, hour) =>
          button(pad(hour), { kind: "range", days, hour }),
        ),
      );
    }
    case "range": {
      const { days, hour } = step;
      return view(
        `${recurrence(days)} at ${pad(hour)}:__ · Choose a minute range.`,
        { kind: "hour", days },
        3,
        Array.from({ length: 6 }, (_, tens) =>
          button(`${tens}0–${tens}9`, { kind: "minute", days, hour, tens }),
        ),
      );
    }
    case "minute": {
      const { days, hour, tens } = step;
      return view(
        `${recurrence(days)} at ${pad(hour)}:${tens}_ · Choose the minute.`,
        { kind: "range", days, hour },
        5,
        Array.from({ length: 10 }, (_, ones) => {
          const minute = tens * 10 + ones;
          return button(pad(minute), { cron: `${minute} ${hour} * * ${days}` });
        }),
      );
    }
  }
}
