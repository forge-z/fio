import { hash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BotConfig } from "../config.js";
import { attention, WorkflowError, type Board } from "./board.js";

const hour = 3_600_000;
const day = 24 * hour;
const limit = 3;

export type WatchChange =
  { action: "watch"; botId: number; ownerId: number } | { action: "unwatch" };

interface Watch {
  approval?: { target?: string; start: number; seen: string[]; spent: number };
  attempts: number[];
}

export function owner(bot: BotConfig) {
  const channel = bot.channel;
  if (
    !bot.enabled ||
    channel?.type !== "telegram" ||
    channel.allowedUserIds.length !== 1
  )
    return;
  const id = channel.allowedUserIds[0];
  if (Number.isSafeInteger(id) && id > 0) return id;
}

export function pairing(name: string, botId: string, ownerId: number) {
  return hash("sha256", JSON.stringify([name, botId, ownerId]));
}

// Separate from boards: a relay can check eligibility without fetching a
// checklist or its evidence. Claims never advance the operator's revision.
function readAndExpire(db: DatabaseSync, bot: string, now: number): Watch {
  const row = db.prepare("SELECT state FROM watches WHERE bot = ?").get(bot);
  if (!row) return { attempts: [] };
  const watch: Watch = JSON.parse(String(row.state));
  const { approval } = watch;
  if (approval?.target && now >= approval.start + day) {
    // Once observed, expiry survives a clock rollback. Keep only counters.
    delete approval.target;
    approval.seen = [];
    save(db, bot, watch);
  }
  return watch;
}

function save(db: DatabaseSync, bot: string, watch: Watch) {
  db.prepare(
    "INSERT INTO watches VALUES (?, ?) ON CONFLICT(bot) DO UPDATE SET state = excluded.state",
  ).run(bot, JSON.stringify(watch));
}

const keys = (board: Board, now: number) =>
  attention(board, now).map((item) => item.key);

export function editWatch(
  db: DatabaseSync,
  bot: BotConfig,
  board: Board,
  input: WatchChange,
  now: number,
) {
  const watch = readAndExpire(db, bot.name, now);
  watch.attempts = watch.attempts.filter((at) => at > now - day);
  if (input.action === "unwatch") {
    delete watch.approval;
  } else {
    const { botId, ownerId } = input;
    if (!Number.isSafeInteger(botId) || botId <= 0 || owner(bot) !== ownerId)
      throw new WorkflowError(
        "Watch requires a Telegram bot ID and its sole allowed owner.",
      );
    if (watch.approval?.target)
      throw new WorkflowError("Unwatch before approving another window.");
    watch.approval = {
      target: pairing(bot.name, String(botId), ownerId),
      start: now,
      seen: keys(board, now),
      spent: 0,
    };
  }
  if (!watch.approval && !watch.attempts.length)
    db.prepare("DELETE FROM watches WHERE bot = ?").run(bot.name);
  else save(db, bot.name, watch);
}

export function watchStatus(db: DatabaseSync, bot: string, now: number) {
  const { approval } = readAndExpire(db, bot, now);
  if (!approval) return { status: "off" };
  return {
    status: !approval.target
      ? "expired"
      : approval.spent >= limit
        ? "spent"
        : "enabled",
    until: new Date(approval.start + day).toISOString(),
    attempts: approval.spent,
  };
}

// Call only inside BEGIN IMMEDIATE. A durable attempt, not an outbox row:
// loss after commit spends the entire batch, even if the outcome is unknown.
export function claimWatch(
  db: DatabaseSync,
  bot: string,
  target: string,
  now: number,
  load: () => Board,
) {
  const watch = readAndExpire(db, bot, now);
  const { approval } = watch;
  if (
    !approval ||
    approval.target !== target ||
    !Number.isSafeInteger(approval.start) ||
    now < approval.start ||
    !Number.isSafeInteger(approval.spent) ||
    approval.spent < 0 ||
    approval.spent >= limit ||
    !Array.isArray(approval.seen) ||
    !watch.attempts.every(Number.isSafeInteger)
  )
    return;
  watch.attempts = watch.attempts.filter((at) => at > now - day);
  if (
    watch.attempts.length >= limit ||
    watch.attempts.some((at) => now - at < 4 * hour)
  )
    return;
  const board = load();
  const ready = keys(board, now);
  const count = ready.filter((key) => !approval.seen.includes(key)).length;
  if (!count || ready.length > 13 || !Number.isSafeInteger(board.revision))
    return;
  approval.seen = ready;
  approval.spent++;
  watch.attempts.push(now);
  save(db, bot, watch);
  return { count, revision: board.revision, until: approval.start + day };
}
