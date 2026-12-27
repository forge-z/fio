import { closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalPath,
  overlaps,
  storage,
  type BotConfig,
  type FioConfig,
} from "../config.js";
import {
  claimWatch,
  editWatch,
  watchStatus,
  type WatchChange,
} from "./watch.js";
import { transaction } from "../store.js";
import {
  change,
  display,
  expire,
  WorkflowError,
  type Board,
  type Change,
  type View,
} from "./board.js";

export interface Storage {
  dataDir: string;
  bots: readonly BotConfig[];
}

// Never open the relay Store here: startup also recovers interrupted work.
function open(config: Storage, create = true) {
  const { dataDir, bots } = config;
  const dir = join(canonicalPath(dataDir), ".workflows");
  if (
    bots.some((bot) =>
      storage(bot, dataDir).some((path) => overlaps(path, dir)),
    )
  )
    throw new WorkflowError("Private workflows cannot overlap bot storage.");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new WorkflowError(
      "Check private workflow directory ownership and permissions.",
    );
  const file = join(dir, "owner.sqlite");
  if (create) {
    try {
      closeSync(openSync(file, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const entry = lstatSync(file);
  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    entry.uid !== stat.uid ||
    entry.mode & 0o077
  )
    throw new WorkflowError(
      "Check private workflow file ownership and permissions.",
    );
  return new DatabaseSync(file);
}

function readBoard(db: DatabaseSync, bot: string, notice = false): Board {
  // Don't bring private evidence or notes into the relay for a count.
  const query = notice
    ? "SELECT json_remove(state, '$.task.review', '$.task.note') AS state FROM boards WHERE bot = ?"
    : "SELECT state FROM boards WHERE bot = ?";
  const row = db.prepare(query).get(bot);
  return row ? JSON.parse(String(row.state)) : { revision: 0, followUps: [] };
}

export type Request = View | { revision: number; input: Change | WatchChange };

export function access(
  config: FioConfig,
  bot: string,
  request: Request,
  clock = Date.now,
): {
  bot: string;
  revision: number;
  watch?: ReturnType<typeof watchStatus>;
} & Partial<ReturnType<typeof display>> {
  const configured = config.bots.find((candidate) => candidate.name === bot);
  if (!configured)
    throw new WorkflowError("--bot must name a bot in the config.");
  const db = open(config);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS boards(bot TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS watches(bot TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;`);
    const result = transaction(db, () => {
      const now = clock();
      const board = readBoard(db, bot);
      const expired = expire(board, now);
      const write = typeof request !== "string";
      const stale = write && (expired || request.revision !== board.revision);
      if (write && !stale) {
        const { input } = request;
        if (input.action === "watch" || input.action === "unwatch")
          editWatch(db, configured, board, input, now);
        else {
          change(board, input, now);
          if (input.action === "clear")
            editWatch(db, configured, board, { action: "unwatch" }, now);
        }
        board.revision++;
      }
      if (expired || (write && !stale))
        db.prepare(
          "INSERT INTO boards VALUES (?, ?) ON CONFLICT(bot) DO UPDATE SET state = excluded.state",
        ).run(bot, JSON.stringify(board));
      if (stale) return;
      return {
        bot,
        revision: board.revision,
        ...(write ? {} : display(board, request, now)),
        ...(request === "brief" && { watch: watchStatus(db, bot, now) }),
      };
    });
    // Commit expiry even if it invalidated this write.
    if (!result)
      throw new WorkflowError(
        "Stale revision. Check status and review the change again.",
      );
    return result;
  } finally {
    db.close();
  }
}

// Relay checks never create storage, wait behind a CLI writer or expire a
// review. Re-read the board revision after commit: unwatch, clear, and even
// unrelated manual edits can safely suppress a claimed send.
export function tryNotice(
  storage: Storage,
  bot: string,
  target: string,
  clock: () => number,
  ready: () => boolean,
  send: (count: number) => Promise<unknown>,
) {
  if (!existsSync(join(storage.dataDir, ".workflows", "owner.sqlite"))) return;
  const db = open(storage, false);
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    const table = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'watches'",
    );
    if (!table.get()) return;
    const active = db.prepare(
      "SELECT 1 FROM watches WHERE bot = ? AND json_extract(state, '$.approval.target') = ?",
    );
    if (!active.get(bot, target)) return;
    const claim = transaction(db, () =>
      claimWatch(db, bot, target, clock(), () => readBoard(db, bot, true)),
    );
    if (!claim || !ready() || clock() >= claim.until) return;
    const current = db.prepare(
      `SELECT 1 FROM boards JOIN watches USING(bot) WHERE bot = ?
       AND json_extract(boards.state, '$.revision') = ?
       AND json_extract(watches.state, '$.approval.target') = ?`,
    );
    if (!current.get(bot, claim.revision, target)) return;
    return send(claim.count);
  } finally {
    db.close();
  }
}
