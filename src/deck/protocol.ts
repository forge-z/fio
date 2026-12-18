export const DECK_PATH = "/v1/deck";
export const FRAME_LIMIT = 2 * 1024 * 1024;
export const INPUT_LIMIT = 8192;
export const SERVER_ID = /^[a-zA-Z0-9_-]{1,48}$/;
export const SECRET = /^[a-zA-Z0-9_-]{32,128}$/;
export const PAIR_CODE = /^[A-Za-z0-9_-]{16}$/;

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseFrame(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    // Ignore malformed frames.
  }
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
}

export function replyId(value: unknown): string | number | null {
  return (typeof value === "string" && value.length <= 80) ||
    (typeof value === "number" && Number.isSafeInteger(value))
    ? value
    : null;
}

export function relayUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== DECK_PATH)
  )
    throw new Error("Enter a wss:// relay URL (optional /v1/deck path).");
  url.pathname = DECK_PATH;
  return url.href;
}
