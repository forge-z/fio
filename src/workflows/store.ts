import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalPath, overlaps, storage, type FioConfig } from "../config.js";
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

// Never open the relay Store here: startup also recovers interrupted work.
function open(config: FioConfig) {
  const { dataDir, bots } = config;
  const dir = join(canonicalPath(dataDir), ".workflows");
  if (
    bots.some((bot) =>
      storage(bot, dataDir).some((path) => overlaps(path, dir)),
    )
  )
    throw new WorkflowError("Private workflows cannot overlap bot storage.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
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

export type Request = View | { revision: number; input: Change };

export function access(
  config: FioConfig,
  bot: string,
  request: Request,
  clock = Date.now,
): { bot: string; revision: number } & Partial<ReturnType<typeof display>> {
  if (!config.bots.some((candidate) => candidate.name === bot))
    throw new WorkflowError("--bot must name a bot in the config.");
  const db = open(config);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS boards(bot TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;`);
    const result = transaction(db, () => {
      const now = clock();
      const row = db.prepare("SELECT state FROM boards WHERE bot = ?").get(bot);
      const board: Board = row
        ? JSON.parse(String(row.state))
        : { revision: 0, followUps: [] };
      const expired = expire(board, now);
      const write = typeof request !== "string";
      const stale = write && (expired || request.revision !== board.revision);
      if (write && !stale) {
        change(board, request.input, now);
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
