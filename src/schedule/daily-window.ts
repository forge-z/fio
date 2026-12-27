const minute = 60_000;
const day = 1440 * minute;

export interface WindowPlan {
  clock: string;
  slots: number[];
  expires: number;
  // Present only on delivery watches. No model calls, even on a match.
  notices?: number;
}

// Resolve the bounded grid once, at review. A poll, restart or change of the
// process timezone must not move the appointments the owner approved.
export function planWindow(
  clock: string,
  total: number,
  zone: string,
  now: number,
  watch = false,
): WindowPlan | undefined {
  const match =
    /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)\/(30|60|120)m$/.exec(
      clock,
    );
  if (!match) return;
  const start = +match[1] * 60 + +match[2];
  const end = +match[3] * 60 + +match[4];
  const step = +match[5];
  const count = (end - start) / step + 1;
  if (
    !Number.isInteger(count) ||
    count < 2 ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > (watch ? count : Math.min(930, count * 30))
  )
    return;

  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  });
  // Use UTC as a coordinate system for local dates, not as the schedule zone.
  const civil = (at: number) => {
    const parts = Object.fromEntries(
      format.formatToParts(at).map((p) => [p.type, Number(p.value)]),
    );
    return Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
    );
  };
  const today = Math.floor(civil(now) / day) * day;
  const slots: number[] = [];
  // Allow room for a partial first day and missing local times/dates.
  for (let d = today; d < today + 35 * day && slots.length < total; d += day) {
    // Sample both sides of a possible offset change, then round-trip each
    // candidate. A gap has no match; in a fold keep only the earlier instant,
    // even if it is already in the past.
    const offsets = new Set<number>();
    for (let t = d - day; t <= d + 2 * day; t += day / 2)
      offsets.add(civil(t) - t);
    for (let m = start; m <= end && slots.length < total; m += step) {
      const local = d + m * minute;
      let first = Infinity;
      for (const offset of offsets) {
        const at = local - offset;
        if (civil(at) === local) first = Math.min(first, at);
      }
      if (Number.isFinite(first) && first > now) slots.push(first);
    }
  }
  if (slots.length !== total) return;
  const expires = slots[total - 1] + minute;
  if (watch && expires > now + day) return;
  return { clock, slots, expires, ...(watch && { notices: 3 }) };
}

// Remove every elapsed appointment. Only the latest one can be launched,
// and only during its own minute. The caller commits this with the claim.
export function spendSlots(plan: WindowPlan, now: number) {
  const next = plan.slots.findIndex((at) => at > now);
  const spent = plan.slots.splice(0, next < 0 ? plan.slots.length : next);
  const latest = spent.at(-1);
  return latest !== undefined && now < latest + minute && now < plan.expires;
}
