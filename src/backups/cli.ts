import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { MAX_BYTES, scopes, snapshot, validate } from "./data.js";
import { BackupError, check, create, directory, read } from "./files.js";

const USAGE = `Offline operator only. See docs/backups.md before use.
  fio backup keygen NEW_KEY
  fio backup pack-stopped DATA KEY NEW_ARCHIVE --bot NAME --include LIST
  fio backup verify ARCHIVE KEY --bot NAME --include LIST
  fio backup extract ARCHIVE KEY NEW_STAGE --bot NAME --include LIST
LIST: comma-separated memory,history,notes,schedules,drafts. One bot, all its chats.
Use file paths, never key material. Private directories (0700); no links or overwrites.
Stop all writers first. Extraction stages plaintext for review, not a live restore.`;

const KEY = Buffer.from("FioBackupKey01");
const MAGIC = Buffer.from("FioBackup01");
const NONCE = 12;
const TAG = 16;
const HEADER = MAGIC.length + NONCE;

function seal(body: Buffer, key: Buffer) {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG,
  });
  cipher.setAAD(MAGIC);
  return Buffer.concat([
    MAGIC,
    nonce,
    cipher.update(body),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function open(path: string, key: Buffer) {
  const bytes = read(path, HEADER + MAX_BYTES + TAG);
  check(
    bytes.length > HEADER + TAG &&
      bytes.subarray(0, MAGIC.length).equals(MAGIC),
  );
  const nonce = bytes.subarray(MAGIC.length, HEADER);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG,
  });
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(bytes.subarray(-TAG));
  try {
    return Buffer.concat([
      decipher.update(bytes.subarray(HEADER, -TAG)),
      decipher.final(),
    ]);
  } catch {
    throw new BackupError(
      "Archive authentication failed. Check the key and backup copy.",
    );
  }
}

function run(args: string[]) {
  const string = { type: "string" } as const;
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: { bot: string, include: string },
  });
  const [command, ...files] = positionals;
  check(
    tokens.length === positionals.length + Object.keys(values).length,
    USAGE,
  );
  const [first, keyFile, target] = files.map((path) => {
    check(path.trim() && !path.split(sep).includes(".."), USAGE);
    return resolve(path);
  });
  if (command === "keygen") {
    check(files.length === 1 && !Object.keys(values).length, USAGE);
    const key = randomBytes(KEY.length + 32);
    KEY.copy(key);
    try {
      create(first, key);
      console.log("New private key created. Keep a separate secure spare.");
    } finally {
      key.fill(0);
    }
    return;
  }
  const { bot, include } = values;
  check(
    (command === "verify" && files.length === 2) ||
      ((command === "pack-stopped" || command === "extract") &&
        files.length === 3),
    USAGE,
  );
  check(bot && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(bot) && include, USAGE);
  const selected = scopes(include);
  const pack = command === "pack-stopped";
  if (pack) {
    check(
      !keyFile.startsWith(first + sep) && !target.startsWith(first + sep),
      "Keep keys and archives outside the data directory.",
    );
  }
  const raw = read(keyFile, KEY.length + 32);
  try {
    check(
      raw.length === KEY.length + 32 && raw.subarray(0, KEY.length).equals(KEY),
      "Not a Fio backup key.",
    );
    const key = raw.subarray(KEY.length);
    const source = pack ? snapshot(first, bot, selected) : undefined;
    if (source) create(target, seal(source, key));
    const body = open(pack ? target : first, key);
    if (source) check(body.equals(source));
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
    const counts = validate(data, bot, selected);
    if (command === "extract") {
      directory(dirname(target));
      mkdirSync(target, { mode: 0o700 });
      create(
        join(target, "recovery.json"),
        Buffer.from(JSON.stringify(data, null, 2) + "\n"),
      );
      console.log(
        "Verified and staged private plaintext. Review before manual recovery.",
      );
    } else {
      console.log(
        pack
          ? "Created and verified encrypted archive."
          : "Verified encrypted archive.",
      );
    }
    console.log(`Records: ${counts}`);
  } finally {
    raw.fill(0);
  }
}

export function backup(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return console.log(USAGE);
  try {
    run(args);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST")
      throw new BackupError("Destination already exists. Use a new name.");
    throw new BackupError(
      "Backup failed. Check arguments, private paths, unused destinations and source schema. See fio backup --help.",
    );
  }
}
