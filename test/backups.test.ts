import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { backup } from "../src/backups/cli.js";
import { Curator } from "../src/memory/curator.js";
import { Transcript } from "../src/memory/transcript.js";
import { Store } from "../src/store.js";

const sql = { skip: typeof DatabaseSync.prototype.deserialize !== "function" };
const mode = (file: string) => statSync(file).mode & 0o777;
const scope = (include: string) => ["--bot", "desk", "--include", include];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "fio-backup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const db = join(data, "fio.sqlite");
  const notes = join(data, "bots", "desk", "memory");
  const key = join(root, "key");
  const archive = join(root, "sealed");
  const stage = join(root, "stage");
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(join(notes, "daily"), { recursive: true, mode: 0o700 });
  writeFileSync(join(notes, "PROFILE.md"), "private-note\n", { mode: 0o600 });
  writeFileSync(join(notes, "daily", "2026-01-01.md"), "a daily note", {
    mode: 0o600,
  });
  writeFileSync(join(notes, "other.md"), "excluded");
  return {
    root,
    data,
    key,
    archive,
    stage,
    db,
    notes,
    pack: ["pack-stopped", data, key, archive],
    extract: ["extract", archive, key, stage],
    verify: ["verify", archive, key],
  };
}

function memory(db: string) {
  const store = new Store(db);
  new Transcript(store.db);
  new Curator(store, "desk", "UTC");
  store.db.exec(`
    INSERT INTO memory_owners(id,bot,channel,chat_id,sender_id) VALUES
      (1,'desk','telegram','room','writer'), (2,'other','telegram','room','writer'),
      (3,'desk','console','room','reader');
    INSERT INTO memory_facts(owner, source, kind, topic, text) VALUES
      (1,1,'profile','colors','private-violet'), (2,2,'profile','colors','excluded'),
      (3,3,'profile','colors','private-green');
    INSERT INTO transcripts(bot,channel,chat_id,sender_id,role,text,at) VALUES
      ('desk','telegram','room','writer','user','private-history',1),
      ('other','telegram','room','writer','user','excluded',1);
    INSERT INTO schedules(bot,chat_id,text,next_run) VALUES
      ('desk','room','private-plan',1), ('other','room','excluded',1);
    INSERT INTO schedule_grants VALUES ('excluded','desk','room','UTC');
    INSERT INTO kv VALUES ('private','excluded');
    ALTER TABLE schedules ADD COLUMN unrelated TEXT DEFAULT 'excluded';
  `);
  store.close();
  chmodSync(db, 0o600);
}

function library(data: string) {
  const dir = join(data, "skill-drafts");
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, "desk.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE versions (revision INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL, saved INTEGER NOT NULL, restored INTEGER, draft TEXT NOT NULL) STRICT`);
  for (const body of ["old", "private-draft"]) {
    const draft = {
      name: "sample",
      description: "Sample",
      triggers: ["test"],
      body,
    };
    db.prepare(
      "INSERT INTO versions(name,saved,draft) VALUES ('sample',1,?)",
    ).run(JSON.stringify(draft));
  }
  db.close();
  chmodSync(path, 0o600);
  return path;
}

test(
  "compiled offline CLI packs only selected bot data, preserving chat scopes and draft history",
  sql,
  (t) => {
    const { root, data, db, key, archive, stage, pack, extract, verify } =
      fixture(t);
    memory(db);
    library(data);
    writeFileSync(join(data, "fio.yaml"), "excluded");
    const before = readFileSync(db);
    const all = scope("memory,history,schedules,drafts,notes");
    const cli = (...args: string[]) => {
      const run = spawnSync(
        process.execPath,
        [resolve("dist/main.js"), "backup", ...args],
        {
          cwd: root,
          encoding: "utf8",
          env: { HOME: root },
        },
      );
      const output = run.stdout + run.stderr;
      assert.equal(run.status, 0, output);
      assert.doesNotMatch(
        output,
        /private-|excluded|desk|writer\b|fio-backup-/,
      );
      return output;
    };
    assert.match(cli("--help"), /pack-stopped/);
    cli("keygen", key);
    cli(...pack, ...all);
    assert.deepEqual(readFileSync(db), before);
    assert.ok(!existsSync(db + "-wal") && !existsSync(db + "-shm"));
    assert.ok(!readFileSync(archive).includes("private-"));
    assert.match(cli(...verify, ...all), /versions: 2/);
    assert.ok(!existsSync(stage));
    cli(...extract, ...all);
    const recovery = join(stage, "recovery.json");
    for (const file of [key, archive, recovery])
      assert.equal(mode(file), 0o600);
    assert.equal(mode(stage), 0o700);
    const json = readFileSync(recovery, "utf8");
    assert.doesNotMatch(json, /excluded|schedule_grants|unrelated/);
    const { bot, records } = JSON.parse(json);
    assert.equal(bot, "desk");
    assert.deepEqual(
      records.memory_owners
        .map((r: { sender_id: string }) => r.sender_id)
        .sort(),
      ["reader", "writer"],
    );
    assert.deepEqual(
      records.memory_facts.map((r: { owner: number }) => r.owner).sort(),
      [1, 3],
    );
    assert.equal(records.transcripts[0].text, "private-history");
    assert.equal(records.schedules[0].text, "private-plan");
    assert.equal(records.notes[0].text, "private-note\n");
    assert.equal(records.notes.length, 2);
    assert.equal(records.versions.length, 2);
    assert.equal(JSON.parse(records.versions[1].draft).body, "private-draft");
  },
);

test("scope is explicit; no silent fallback, overwrite or extraction before authentication", (t) => {
  const { root, key, archive, stage, pack, verify, extract } = fixture(t);
  const notes = scope("notes");
  backup(["keygen", key]);
  const original = readFileSync(key);
  assert.throws(() => backup(["keygen", key]));
  assert.deepEqual(readFileSync(key), original);
  for (const flags of [
    [],
    scope("notes,notes"),
    scope("all"),
    scope("notes,drafts"),
    [...notes, "--bot", "other"],
  ]) {
    assert.throws(() => backup([...pack, ...flags]));
    assert.ok(!existsSync(archive));
  }
  backup([...pack, ...notes]);
  const bytes = readFileSync(archive);
  assert.throws(() => backup([...pack, ...notes]));
  assert.deepEqual(readFileSync(archive), bytes);
  const other = join(root, "other");
  backup(["keygen", other]);
  assert.throws(
    () => backup(["verify", archive, other, ...notes]),
    /authentication/,
  );
  assert.throws(() => backup([...verify, ...scope("memory")]));
  assert.throws(() =>
    backup([...extract, "--bot", "else", "--include", "notes"]),
  );
  const corrupt = Buffer.from(bytes);
  corrupt[30] ^= 1;
  for (const bad of [corrupt, bytes.subarray(0, -1)]) {
    writeFileSync(archive, bad);
    assert.throws(() => backup([...extract, ...notes]));
    assert.ok(!existsSync(stage));
  }
  writeFileSync(archive, bytes);
  mkdirSync(stage, { mode: 0o700 });
  assert.throws(() => backup([...extract, ...notes]));
  assert.ok(!existsSync(join(stage, "recovery.json")));
});

test("links, unsafe private modes and likely credentials fail without logging input", (t) => {
  const { root, notes, key, pack, archive } = fixture(t);
  const path = join(notes, "MEMORY.md");
  const invoke = () => backup([...pack, ...scope("notes")]);
  backup(["keygen", key]);
  chmodSync(key, 0o644);
  assert.throws(invoke);
  chmodSync(key, 0o600);
  linkSync(key, path);
  assert.throws(invoke);
  unlinkSync(path);
  symlinkSync(key, path);
  assert.throws(invoke);
  unlinkSync(path);
  const alias = join(root, "alias");
  symlinkSync(notes, alias);
  assert.throws(() => backup(["keygen", join(alias, "unused")]));
  writeFileSync(path, "password=synthetic-canary", { mode: 0o600 });
  assert.throws(
    invoke,
    (error: Error) =>
      /credential/.test(error.message) &&
      !/synthetic|fio-backup-/.test(error.message),
  );
  assert.ok(!existsSync(archive));
});

test(
  "memory-only selection does not export history, schedules or drafts",
  sql,
  (t) => {
    const { data, key, db, stage, pack, extract } = fixture(t);
    memory(db);
    library(data);
    backup(["keygen", key]);
    backup([...pack, ...scope("memory")]);
    backup([...extract, ...scope("memory")]);
    const json = readFileSync(join(stage, "recovery.json"), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(json).records).sort(), [
      "memory_facts",
      "memory_owners",
    ]);
    assert.doesNotMatch(json, /excluded|private-(plan|history|draft|note)/);
    assert.match(json, /private-violet/);
  },
);

test(
  "sidecars including orphans, damaged databases and incompatible legacy tables fail closed",
  sql,
  (t) => {
    const { data, key, archive, db, pack } = fixture(t);
    backup(["keygen", key]);
    const invoke = () => backup([...pack, ...scope("memory")]);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      writeFileSync(db + suffix, "");
      assert.throws(invoke, /sidecar/);
      unlinkSync(db + suffix);
    }
    memory(db);
    const original = readFileSync(db);
    const legacy = new DatabaseSync(db);
    legacy.exec("ALTER TABLE memory_facts DROP COLUMN meta");
    legacy.close();
    const before = readFileSync(db);
    assert.throws(invoke);
    assert.deepEqual(readFileSync(db), before);
    writeFileSync(db, original.subarray(0, 4096));
    assert.throws(invoke);
    writeFileSync(db, original);
    const file = library(data);
    const broken = new DatabaseSync(file);
    broken.exec("UPDATE versions SET draft='{}'");
    broken.close();
    assert.throws(() => backup([...pack, ...scope("drafts")]));
    symlinkSync("missing", file + "-wal");
    assert.throws(() => backup([...pack, ...scope("drafts")]), /sidecar/);
    assert.ok(!existsSync(archive));
    backup([...pack, ...scope("memory")]);
  },
);
