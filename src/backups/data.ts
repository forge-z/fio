import { hash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { containsCredential } from "../memory/entries.js";
import { validSkillName } from "../skills.js";
import { check, directory, exists, read } from "./files.js";

const MiB = 1024 * 1024;
export const MAX_BYTES = 16 * MiB;
const DAILY = /^daily\/\d{4}-\d{2}-\d{2}\.md$/;
const NOTES = ["PROFILE.md", "MEMORY.md"];

// Literal projections only. Never archive SQLite pages, SELECT *, settings,
// delivery payloads, grants, native sessions or credentials.
const tables = {
  memory: ["memory_owners", "memory_facts"],
  history: ["transcripts"],
  schedules: ["schedules"],
  drafts: ["versions"],
  notes: ["notes"],
} as const;
export type Scope = keyof typeof tables;
type Table = (typeof tables)[Scope][number];
const columns: Record<Table, string> = {
  memory_owners: "id bot channel chat_id sender_id enabled revision night",
  memory_facts:
    "owner source kind topic text consolidated digest local_replacement meta active",
  transcripts: "id bot channel chat_id sender_id role text at cron_id",
  schedules:
    "id bot chat_id text cron timezone next_run kind model effort paused",
  versions: "revision name saved restored draft",
  notes: "name text",
};
const integers = new Set(
  "id enabled revision owner source consolidated digest local_replacement active at cron_id next_run paused saved restored".split(
    " ",
  ),
);
const nullable = new Set(
  "meta cron_id cron timezone model effort restored".split(" "),
);

type Row = Record<string, unknown>;
function object(value: unknown, fields: string[]): asserts value is Row {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(
    Object.keys(value).length === fields.length &&
      fields.every((field) => Object.hasOwn(value, field)),
  );
}

export function scopes(input: string): Scope[] {
  const names = input.split(",");
  check(
    names.every((name) => Object.hasOwn(tables, name)) &&
      new Set(names).size === names.length,
    "Select distinct scopes: memory, history, notes, schedules, drafts.",
  );
  return names as Scope[];
}

function text(value: unknown): asserts value is string {
  check(typeof value === "string" && !value.includes("\0"));
  check(
    !containsCredential(value),
    "Possible credential in selected data. Review the source privately.",
  );
}

function draft(row: Row) {
  const data: unknown = JSON.parse(String(row.draft));
  object(data, ["name", "description", "triggers", "body"]);
  text(data.name);
  text(data.description);
  text(data.body);
  check(data.name === row.name && validSkillName(data.name));
  check(
    data.body.trim() &&
      data.body.length <= 6000 &&
      data.description.trim() &&
      data.description.length <= 400,
  );
  check(
    Array.isArray(data.triggers) &&
      data.triggers.length > 0 &&
      data.triggers.length <= 20,
  );
  for (const trigger of data.triggers) {
    text(trigger);
    check(trigger.trim());
  }
}

// Recheck after authentication, including the operator's expected bot and
// scope. The recovery file is data for review, never an import program.
export function validate(value: unknown, bot: string, include: Scope[]) {
  object(value, ["bot", "created", "records"]);
  check(value.bot === bot && Number.isSafeInteger(value.created));
  const names = include.flatMap((scope) => tables[scope]);
  object(value.records, names);
  const owners = new Set<unknown>();
  const counts: string[] = [];
  let count = 0;
  for (const table of names) {
    const fields = columns[table].split(" ");
    const rows = value.records[table];
    check(Array.isArray(rows));
    for (const row of rows) {
      object(row, fields);
      for (const field of fields) {
        const item = row[field];
        if (item === null && nullable.has(field)) continue;
        if (integers.has(field)) check(Number.isSafeInteger(item));
        else text(item);
      }
      if (Object.hasOwn(row, "bot")) check(row.bot === bot);
      if (table === "memory_owners") owners.add(row.id);
      if (table === "memory_facts") check(owners.has(row.owner));
      if (table === "versions") draft(row);
      if (table === "notes")
        check(NOTES.includes(String(row.name)) || DAILY.test(String(row.name)));
    }
    count += rows.length;
    counts.push(`${table}: ${rows.length}`);
  }
  check(count, "No records found. Check the selected bot and scope.");
  return counts.join(", ");
}

function stopped(path: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    check(
      !exists(path + suffix),
      "SQLite sidecar present. Stop all writers cleanly; never delete sidecars to force a backup.",
    );
  }
}

function database(path: string, drafts: boolean) {
  stopped(path);
  const bytes = read(path, (drafts ? 32 : 64) * MiB, drafts);
  stopped(path);
  return bytes;
}

function notes(root: string, bot: string) {
  const dir = join(root, "bots", bot, "memory");
  directory(dir, false);
  const files = NOTES.filter((name) => exists(join(dir, name)));
  const daily = join(dir, "daily");
  if (exists(daily)) {
    directory(daily, false);
    for (const name of readdirSync(daily).sort()) {
      if (DAILY.test(`daily/${name}`)) files.push(`daily/${name}`);
    }
  }
  check(files.length <= 2048);
  let budget = MAX_BYTES;
  return files.map((name) => {
    const bytes = read(join(dir, name), Math.min(64000, budget), false);
    budget -= bytes.length;
    return {
      name,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
    };
  });
}

export function snapshot(root: string, bot: string, include: Scope[]) {
  directory(root);
  const fio = join(root, "fio.sqlite");
  stopped(fio);
  const records: Partial<Record<Table, Row[]>> = {};
  let budget = MAX_BYTES;
  function add(table: Table, rows: Iterable<Row>) {
    const result: Row[] = [];
    for (const row of rows) {
      budget -= Buffer.byteLength(JSON.stringify(row)) + 1;
      check(
        budget >= 0,
        "Selected data exceeds the backup limit. Try fewer scopes.",
      );
      result.push(row);
    }
    records[table] = result;
  }

  function project(path: string, selected: Table[], drafts: boolean) {
    const bytes = database(path, drafts);
    const digest = hash("sha256", bytes);
    check(
      bytes.length >= 512 &&
        bytes.subarray(0, 16).toString() === "SQLite format 3\0",
    );
    check(bytes[18] === bytes[19] && (bytes[18] === 1 || bytes[18] === 2));
    // sqlite3_deserialize cannot open WAL format. A clean Fio shutdown can
    // leave WAL mode in the header. Change only the sidecar-free RAM copy.
    bytes[18] = bytes[19] = 1;
    const db = new DatabaseSync(":memory:", {
      allowExtension: false,
      defensive: true,
    });
    try {
      check(
        typeof db.deserialize === "function",
        "Use a supported Node release with SQLite deserialize, such as Node 24.24+.",
      );
      db.deserialize(bytes);
      db.exec(
        "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY",
      );
      check(
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
        "SQLite integrity check failed.",
      );
      const size = db
        .prepare(
          "SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size",
        )
        .get();
      check(size?.bytes === bytes.length, "Unexpected SQLite file size.");
      const ordinary = db.prepare(
        "SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?",
      );
      if (!drafts) check(ordinary.get("chats") && ordinary.get("kv"));
      for (const table of selected) {
        check(
          ordinary.get(table),
          "Missing selected table. Check the scope and Fio revision.",
        );
        if (table === "memory_facts") {
          check(
            !db.prepare("PRAGMA foreign_key_check(memory_facts)").get(),
            "Memory ownership is inconsistent.",
          );
        }
        const fields = columns[table].split(" ").join(",");
        const filter =
          table === "memory_facts"
            ? "owner IN (SELECT id FROM memory_owners WHERE bot COLLATE BINARY=?)"
            : "bot COLLATE BINARY=?";
        const query = db.prepare(
          `SELECT ${fields} FROM ${table} ${drafts ? "ORDER BY revision" : `WHERE ${filter}`}`,
        );
        add(table, drafts ? query.iterate() : query.iterate(bot));
      }
    } finally {
      db.close();
    }
    return () =>
      check(
        hash("sha256", database(path, drafts)) === digest,
        "Database changed during backup.",
      );
  }

  const selected = include
    .flatMap((scope) => tables[scope])
    .filter((name) => name !== "notes" && name !== "versions");
  const confirm = selected.length ? project(fio, selected, false) : undefined;
  const drafts = include.includes("drafts")
    ? project(join(root, "skill-drafts", `${bot}.sqlite`), ["versions"], true)
    : undefined;
  if (include.includes("notes")) add("notes", notes(root, bot));
  confirm?.();
  drafts?.();
  if (records.notes)
    check(
      isDeepStrictEqual(records.notes, notes(root, bot)),
      "Notes changed during backup.",
    );
  stopped(fio);
  const value = { bot, created: Date.now(), records };
  validate(value, bot, include);
  const body = Buffer.from(JSON.stringify(value));
  check(body.length <= MAX_BYTES);
  return body;
}
