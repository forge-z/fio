/** The stable, non-secret part of a Telegram bot token. */
export function telegramId(token?: string) {
  const prefix = /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token?.trim() ?? "")?.[1];
  const id = Number(prefix);
  return Number.isSafeInteger(id) && id > 0 ? prefix : undefined;
}
