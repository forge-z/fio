export const DEFAULT_HANDOFF_TTL_HOURS = 24;
const HOUR_MS = 3_600_000;

export function validHandoffTtl(hours: number) {
  return (
    Number.isSafeInteger(hours) &&
    hours > 0 &&
    Number.isSafeInteger(hours * HOUR_MS)
  );
}

/** Filenames (including legacy handoffs) have second precision. */
export function handoffMinTime(now: number, hours: number) {
  return Math.floor(now / 1000) * 1000 - hours * HOUR_MS + 1000;
}
