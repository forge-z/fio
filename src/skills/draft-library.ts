import { lstatSync, mkdirSync, writeFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { canonicalPath, loadConfig, overlaps, storage } from "../config.js";
import {
  DraftError,
  draftDiff,
  draftFrom,
  duplicates,
  type Draft,
} from "./draft.js";

function privatePath(stat: Stats, directory: boolean) {
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    stat.mode & 0o077 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new DraftError(
      "Use owner-only draft storage (0700 directory, 0600 files), not links.",
    );
}

function databasePath(
  file: string,
  bot: string,
  create: boolean,
  env: NodeJS.ProcessEnv,
) {
  const { bots, dataDir } = loadConfig(file, env);
  if (!bots.some((b) => b.name === bot))
    throw new DraftError("--bot must name a configured bot.");
  const dir = join(dataDir, "skill-drafts");
  if (
    canonicalPath(dir) !== dir ||
    overlaps(dir, canonicalPath(file)) ||
    bots.some((b) => storage(b, dataDir).some((path) => overlaps(path, dir)))
  )
    throw new DraftError(
      "Keep draft storage separate from config, workspaces, memory, channel state and links.",
    );
  const stat = lstatSync(dataDir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.mode & 0o022))
    throw new DraftError(
      "Use a data directory not writable by group or others.",
    );
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (!root) return ":memory:";
  privatePath(root, true);
  const db = join(dir, `${bot}.sqlite`);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = lstatSync(db + suffix, { throwIfNoEntry: false });
    if (sidecar) privatePath(sidecar, false);
  }
  const existing = lstatSync(db, { throwIfNoEntry: false });
  if (existing) privatePath(existing, false);
  else if (create) writeFileSync(db, "", { flag: "wx", mode: 0o600 });
  else return ":memory:";
  return db;
}

// Independent transactions: never initialize the relay Store, recover deliveries,
// or write a skill file. Revisions are unique even across deletion/recreation.
export function withLibrary<T>(
  file: string,
  bot: string,
  mode: "read" | "update" | "create",
  run: (library: DraftLibrary) => T,
  env: NodeJS.ProcessEnv = process.env,
) {
  const path = databasePath(file, bot, mode === "create", env);
  if (path === ":memory:" && mode === "update")
    throw new DraftError("Draft or revision not found.");
  const write = mode !== "read";
  const db = new DatabaseSync(path, {
    readOnly: !write && path !== ":memory:",
  });
  try {
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON;",
    );
    if (mode === "create" || path === ":memory:")
      db.exec(`CREATE TABLE IF NOT EXISTS versions (
      revision INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      saved INTEGER NOT NULL, restored INTEGER, draft TEXT NOT NULL
    ) STRICT`);
    db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    const result = run(new DraftLibrary(db));
    db.exec("COMMIT");
    return result;
  } finally {
    db.close(); // Rolls back an unfinished transaction.
  }
}

function readVersion(row: Record<string, SQLOutputValue>) {
  const draft = draftFrom(JSON.parse(String(row.draft)));
  if (draft.name !== row.name) throw new DraftError("Invalid draft library.");
  return { revision: Number(row.revision), ...draft };
}

class DraftLibrary {
  constructor(private db: DatabaseSync) {}

  heads() {
    return this.db
      .prepare(
        `SELECT revision, name, draft FROM versions WHERE revision IN
      (SELECT max(revision) FROM versions GROUP BY name) ORDER BY name`,
      )
      .all()
      .map(readVersion);
  }

  get(name: string, revision?: number) {
    const row = this.db
      .prepare(
        `SELECT revision, name, draft FROM versions WHERE name=? AND (? IS NULL OR revision=?)
      ORDER BY revision DESC LIMIT 1`,
      )
      .get(name, revision ?? null, revision ?? null);
    if (!row) throw new DraftError("Draft or revision not found.");
    return readVersion(row);
  }

  history(name: string) {
    return this.db
      .prepare(
        "SELECT revision, saved, restored FROM versions WHERE name=? ORDER BY revision DESC",
      )
      .all(name)
      .map((row) => ({
        revision: row.revision,
        saved: new Date(Number(row.saved)).toISOString(),
        restoredFrom: row.restored,
      }));
  }

  check(draft: Draft, expected?: number) {
    const all = this.heads();
    const current = all.find((d) => d.name === draft.name);
    if (current && expected === undefined)
      throw new DraftError(
        "Name taken. Edit the YAML from show, keeping revision.",
      );
    if (current?.revision !== expected)
      throw new DraftError("Stale revision. Reload with show.");
    if (!current && all.length >= 30)
      throw new DraftError("Library full (30 drafts per bot).");
    return {
      changes: current ? draftDiff(current, draft) : "New draft",
      similar: duplicates(draft, all),
    };
  }

  save(input: Draft, expected?: number, restored?: number) {
    const { name, description, body, triggers } = input;
    const draft = draftFrom({ name, description, body, triggers });
    const { changes, similar } = this.check(draft, expected);
    if (!changes) throw new DraftError("No changes.");
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO versions(name, saved, restored, draft) VALUES(?,?,?,?)",
      )
      .run(name, Date.now(), restored ?? null, JSON.stringify(draft));
    this.db
      .prepare(
        `DELETE FROM versions WHERE revision IN
      (SELECT revision FROM versions WHERE name=? ORDER BY revision DESC LIMIT -1 OFFSET 20)`,
      )
      .run(name);
    return { name, revision: Number(lastInsertRowid), similar };
  }

  remove(name: string, expected: number) {
    if (this.get(name).revision !== expected)
      throw new DraftError("Stale revision. Reload with show.");
    this.db.prepare("DELETE FROM versions WHERE name=?").run(name);
  }
}
