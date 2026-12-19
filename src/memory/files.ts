import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  constants,
  fstatSync,
  lstatSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, normalize, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inDirectory } from "../files/workspace.js";
import { containsEntry, storable } from "./entries.js";
import { DEFAULT_HANDOFF_TTL_HOURS, handoffMinTime } from "./handoff.js";

/**
 * A bot's Markdown memory: `PROFILE.md`, `MEMORY.md` (durable facts, capped), `daily/`
 * (dated notes) and `handoff/` (session summaries). Nothing here is ever put
 * into a prompt by fio; the agent reaches it through the fio-memory MCP tools.
 */

export const PROFILE_FILE = "PROFILE.md";
export const PROFILE_LIMIT = 4_000;
export const MEMORY_FILE = "MEMORY.md";
/** Same cap and semantics as pi-bot `MEMORY_LIMIT`: UTF-8 bytes, more than this is refused. */
export const MEMORY_LIMIT = 8_000;
/** Largest file `memory_read` returns. */
export const READ_LIMIT = 64_000;
export const SEARCH_OUTPUT_CAP = 4_000;
const SEARCH_MAX_HITS = 20;
const SEARCH_MAX_FILES = 64;
const SEARCH_MAX_ENTRIES = 4096;
const SEARCH_MAX_TERMS = 32;
const HIT_TEXT_CAP = 300;
const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;
const HANDOFF_SCOPE = /^[0-9a-f]{64}-/;
const HANDOFF_STAMP =
  /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})Z(?:-\d+)?\.md$/;

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  score: number;
}

interface NoteSnapshot {
  path: string;
  content: string;
}

export type UpdateResult =
  { ok: true; bytes: number } | { ok: false; error: string };

function appendLine(before: string, line: string) {
  return `${before}${before && !before.endsWith("\n") ? "\n" : ""}${line}\n`;
}

function words(text: string) {
  return (
    text
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function searchTerms(query: string) {
  return [...new Set(words(query.slice(0, SEARCH_OUTPUT_CAP)))]
    .filter((term) => term.length >= 2 || /\d/.test(term))
    .slice(0, SEARCH_MAX_TERMS);
}

function searchCap(limit: number) {
  return Math.max(1, Math.min(SEARCH_MAX_HITS, Math.floor(limit) || 1));
}

function rankLines(
  hits: SearchHit[],
  path: string,
  content: string,
  terms: string[],
  cap: number,
) {
  content.split("\n").forEach((text, index) => {
    const tokens = words(text);
    let distinct = 0;
    let count = 0;
    for (const term of terms) {
      let matches = 0;
      for (const token of tokens) if (token.startsWith(term)) matches++;
      if (matches) distinct++;
      count += matches;
    }
    if (!distinct) return;
    const score = distinct * 100 + Math.min(count, 99);
    if (hits.length >= cap && score <= hits[cap - 1]!.score) return;
    const hit = { path, line: index + 1, text: text.trim(), score };
    const before = hits.findIndex((existing) => existing.score < score);
    hits.splice(before < 0 ? hits.length : before, 0, hit);
    if (hits.length > cap) hits.pop();
  });
}

function rankNotes(
  notes: NoteSnapshot[],
  terms: string[],
  cap: number,
): SearchHit[] {
  if (!notes.length) return [];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY");
    try {
      db.exec(`CREATE VIRTUAL TABLE notes USING fts5(
        path UNINDEXED, line UNINDEXED, text, tokenize='unicode61 remove_diacritics 2'
      )`);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes("no such module: fts5")
      )
        throw error;
      const hits: SearchHit[] = [];
      for (const { path, content } of notes)
        rankLines(hits, path, content, terms, cap);
      return hits;
    }
    db.exec("BEGIN");
    const insert = db.prepare(
      "INSERT INTO notes(path,line,text) VALUES (?,?,?)",
    );
    for (const { path, content } of notes) {
      content.split("\n").forEach((line, index) => {
        const text = line.trim();
        if (text) insert.run(path, index + 1, text);
      });
    }
    db.exec("COMMIT");
    return db
      .prepare(
        `SELECT path,line,text,-bm25(notes) AS score
        FROM notes WHERE notes MATCH ? ORDER BY score DESC, rowid LIMIT ?`,
      )
      .all(terms.map((term) => `"${term}"*`).join(" OR "), cap)
      .map(({ path, line, text, score }) => ({
        path: String(path),
        line: Number(line),
        text: String(text),
        score: Number(score),
      }));
  } finally {
    db.close();
  }
}

function formatHits(hits: SearchHit[]) {
  const out: string[] = [];
  let size = 0;
  for (const hit of hits) {
    const text =
      hit.text.length > HIT_TEXT_CAP
        ? `${hit.text.slice(0, HIT_TEXT_CAP)}…`
        : hit.text;
    const line = `${hit.path}:${hit.line}: ${text}`;
    if (size + line.length + 1 > SEARCH_OUTPUT_CAP) break;
    out.push(line);
    size += line.length + 1;
  }
  return out.join("\n");
}

function decodeRecall(data: Buffer, truncated: boolean, limit: number) {
  const value = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(data, { stream: truncated });
  return truncated ? value + `\n[truncated at ${limit} bytes]` : value;
}

/** Atomic: write a temporary file, flush, rename. */
function writeAtomically(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.write-${randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

function checkDirectory(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unsafe memory directory.");
}

/** Read a bounded UTF-8 prefix for recall. Never edit from a truncated snapshot. */
function readFile(path: string, limit: number, editing = false) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error("Unsafe memory file.");
    const truncated = stat.size > limit;
    if (editing && truncated)
      throw new Error(`Memory file exceeds ${limit} bytes.`);
    const data = Buffer.alloc(Math.min(limit, stat.size));
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) throw new Error("Memory changed during read.");
      offset += n;
    }
    return decodeRecall(data, truncated, limit);
  } finally {
    closeSync(fd);
  }
}

async function readRecall(path: string, limit: number) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error("Unsafe memory file.");
    const data = Buffer.alloc(Math.min(limit, stat.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset);
      if (!bytesRead) throw new Error("Memory changed during read.");
      offset += bytesRead;
    }
    return decodeRecall(data, stat.size > limit, limit);
  } finally {
    await file.close();
  }
}

async function withRecallDirectory<T>(
  path: string,
  read: (dir: string) => Promise<T>,
) {
  if (!(await lstat(path)).isDirectory())
    throw new Error("Unsafe memory directory.");
  if (process.platform !== "linux") return read(path);
  const dir = await open(
    path,
    constants.O_RDONLY |
      constants.O_DIRECTORY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
  );
  try {
    return await read(`/proc/self/fd/${dir.fd}`);
  } finally {
    await dir.close();
  }
}

async function newestMarkdown(dir: string, accepts: (name: string) => boolean) {
  const directory = await opendir(dir);
  const names: string[] = [];
  try {
    for (let i = 0; i < SEARCH_MAX_ENTRIES; i++) {
      const entry = await directory.read();
      if (!entry) break;
      if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        !entry.name.startsWith(".") &&
        accepts(entry.name)
      )
        names.push(entry.name);
    }
  } finally {
    await directory.close();
  }
  return names.sort().reverse();
}

function readOrEmpty(path: string, limit = READ_LIMIT) {
  checkDirectory(dirname(path));
  try {
    return readFile(path, limit, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function listMarkdown(dir: string) {
  try {
    checkDirectory(dir);
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .sort();
  } catch {
    return [];
  }
}

export class MemoryFiles {
  private readonly now: () => number;
  private readonly timezone?: string;
  private readonly handoffPrefix: string | null;
  private readonly handoffTtlHours: number;

  constructor(
    readonly dir: string,
    options: {
      now?: () => number;
      timezone?: string;
      handoffScope?: string | null;
      handoffTtlHours?: number;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.timezone = options.timezone;
    this.handoffTtlHours = options.handoffTtlHours ?? DEFAULT_HANDOFF_TTL_HOURS;
    this.handoffPrefix =
      options.handoffScope === null
        ? null
        : options.handoffScope === undefined
          ? ""
          : createHash("sha256").update(options.handoffScope).digest("hex") +
            "-";
  }

  private ownsHandoff(name: string) {
    return (HANDOFF_SCOPE.exec(name)?.[0] ?? "") === this.handoffPrefix;
  }

  private activeHandoff(name: string) {
    if (!this.ownsHandoff(name)) return false;
    const stamp = HANDOFF_STAMP.exec(name.replace(HANDOFF_SCOPE, ""));
    return (
      !!stamp &&
      Date.parse(`${stamp[1]}:${stamp[2]}:${stamp[3]}Z`) >=
        handoffMinTime(this.now(), this.handoffTtlHours)
    );
  }

  /** `YYYY-MM-DD` and `HH:MM` in the bot's zone. */
  private clock() {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: this.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(this.now())
        .map((part) => [part.type, part.value]),
    );
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      time: `${parts.hour}:${parts.minute}`,
    };
  }

  /** Every searchable file, by priority: MEMORY.md, PROFILE.md, newest handoff, newest daily. */
  private files() {
    checkDirectory(this.dir);
    const handoffs =
      this.handoffPrefix === null
        ? []
        : listMarkdown(join(this.dir, "handoff"))
            .filter((name) => this.activeHandoff(name))
            .reverse()
            .map((name) => `handoff/${name}`);
    const daily = listMarkdown(join(this.dir, "daily"))
      .filter((name) => DAILY.test(name))
      .reverse()
      .map((name) => `daily/${name}`);
    return [MEMORY_FILE, PROFILE_FILE, ...handoffs, ...daily];
  }

  searchHits(query: string, limit = 8): SearchHit[] {
    const terms = searchTerms(query);
    if (!terms.length) return [];
    const notes: NoteSnapshot[] = [];
    for (const path of this.files().slice(0, SEARCH_MAX_FILES)) {
      try {
        notes.push({ path, content: this.read(path) });
      } catch {
        continue;
      }
    }
    return rankNotes(notes, terms, searchCap(limit));
  }

  /** `path:line: text` lines, each and all capped. */
  search(query: string, limit = 8) {
    return formatHits(this.searchHits(query, limit));
  }

  async searchAsync(query: string, limit = 8) {
    const terms = searchTerms(query);
    if (!terms.length) return "";
    const notes: NoteSnapshot[] = [];
    const scan = async (dir: string, name: string, path = name) => {
      try {
        const content = await readRecall(
          join(dir, name),
          path === PROFILE_FILE ? PROFILE_LIMIT : READ_LIMIT,
        );
        notes.push({ path, content });
      } catch {
        // A missing or unsafe file is not searchable.
      }
    };
    try {
      await withRecallDirectory(this.dir, async (root) => {
        await scan(root, MEMORY_FILE);
        await scan(root, PROFILE_FILE);
        let remaining = SEARCH_MAX_FILES - 2;
        for (const folder of ["handoff", "daily"]) {
          if (folder === "handoff" && this.handoffPrefix === null) continue;
          try {
            await withRecallDirectory(join(root, folder), async (dir) => {
              const names = await newestMarkdown(dir, (name) =>
                folder === "handoff"
                  ? this.activeHandoff(name)
                  : DAILY.test(name),
              );
              for (const name of names.slice(0, remaining)) {
                await scan(dir, name, `${folder}/${name}`);
                remaining--;
              }
            });
          } catch {
            continue;
          }
          if (!remaining) break;
        }
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return formatHits(rankNotes(notes, terms, searchCap(limit)));
  }

  /** A Markdown file inside the memory directory. */
  private resolve(path: string) {
    const clean = normalize(path.trim()).replace(/^(\.\/)+/, "");
    if (
      !clean ||
      clean.startsWith("..") ||
      clean.startsWith(sep) ||
      /^[a-z]:/i.test(clean)
    )
      throw new Error(
        "The path must be inside the memory directory (for example MEMORY.md or daily/2026-01-31.md).",
      );
    if (!clean.endsWith(".md"))
      throw new Error("Only Markdown (.md) files can be read.");
    checkDirectory(this.dir);
    let parent = this.dir;
    for (const segment of clean.split(sep).slice(0, -1)) {
      parent = join(parent, segment);
      checkDirectory(parent);
    }
    return join(this.dir, clean);
  }

  read(path: string) {
    const file = this.resolve(path);
    const [folder, name, nested] = relative(this.dir, file).split(sep);
    if (
      folder?.toLowerCase() === "handoff" &&
      (!name || nested || !this.activeHandoff(name))
    )
      throw new Error("No such memory file.");
    return readFile(
      file,
      file === join(this.dir, PROFILE_FILE) ? PROFILE_LIMIT : READ_LIMIT,
    );
  }

  /** Only the inbound command supplies a profile entry. No assistant text or inferred facts. */
  remember(message: string) {
    const match =
      /^\/remember(?:@[\w.]+)?[ \t]+(profile|durable|daily)[ \t]+(.+)$/i.exec(
        message.trim(),
      );
    const line = match?.[2].trim() ?? "";
    if (
      !match ||
      [...line].length < 8 ||
      [...line].length > 450 ||
      /^#|^[-*+]\s/.test(line) ||
      !storable(line)
    )
      return "Use /remember profile|durable|daily followed by one plain line of 8–450 characters. Omit secrets and operational data.";
    const kind = match[1].toLowerCase();
    const daily = `daily/${this.clock().day}.md`;
    checkDirectory(this.dir);
    const profile = readOrEmpty(join(this.dir, PROFILE_FILE), PROFILE_LIMIT);
    const durable = readOrEmpty(join(this.dir, MEMORY_FILE), MEMORY_LIMIT);
    const today = readOrEmpty(join(this.dir, daily));
    if (
      [profile, durable, today].some((contents) =>
        containsEntry(contents, line),
      )
    )
      return "Already remembered.";
    if (kind === "daily") return `Saved in ${this.note(line)}.`;
    if (kind === "durable") {
      const result = this.update("", `- ${line}`);
      return result.ok ? "Saved in MEMORY.md." : result.error;
    }
    const next = appendLine(profile, `- ${line}`);
    if (Buffer.byteLength(next) > PROFILE_LIMIT)
      return `PROFILE.md would exceed ${PROFILE_LIMIT} bytes.`;
    writeAtomically(join(this.dir, PROFILE_FILE), next);
    return "Saved in PROFILE.md.";
  }

  /** Appends one `- HH:MM text` line to today's daily note. Returns its path. */
  note(text: string) {
    const line = text.replace(/\s+/g, " ").trim();
    if (!line) throw new Error("The note is empty.");
    const { day, time } = this.clock();
    const path = `daily/${day}.md`;
    if (line.length > 2000 || !storable(line))
      throw new Error("Unsafe or oversized note.");
    const file = this.resolve(path);
    const before = readOrEmpty(file);
    if (containsEntry(before, line)) return path;
    const after = appendLine(before, `- ${time} ${line}`);
    if (Buffer.byteLength(after) > READ_LIMIT)
      throw new Error(`Daily note would exceed ${READ_LIMIT} bytes.`);
    writeAtomically(file, after);
    return path;
  }

  /**
   * Replaces `old` with `next` in MEMORY.md. An empty `old` appends `next` as a
   * new line; an empty `next` deletes. `old` must occur exactly once. A result
   * over MEMORY_LIMIT bytes is refused and the file is left as it was.
   */
  update(old: string, next: string): UpdateResult {
    const file = join(this.dir, MEMORY_FILE);
    const before = readOrEmpty(file);
    let after: string;
    if (!old) {
      if (!next.trim()) return { ok: false, error: "Nothing to add." };
      if (containsEntry(before, next))
        return { ok: true, bytes: Buffer.byteLength(before) };
      after = appendLine(before, next.trimEnd());
    } else {
      const count = before.split(old).length - 1;
      if (count === 0)
        return {
          ok: false,
          error:
            "The old text was not found in MEMORY.md. Read it first with memory_read.",
        };
      if (count > 1)
        return {
          ok: false,
          error: `The old text occurs ${count} times in MEMORY.md; include more surrounding text so it is unique.`,
        };
      after = before.replace(old, () => next);
    }
    const bytes = Buffer.byteLength(after);
    if (bytes > MEMORY_LIMIT)
      return {
        ok: false,
        error: `Refused: MEMORY.md would be ${bytes} bytes; the limit is ${MEMORY_LIMIT}. Condense or remove older entries first.`,
      };
    const existing = new Set(before.split(/\r?\n/));
    if (
      after
        .split(/\r?\n/)
        .some((line) => !existing.has(line) && !storable(line))
    )
      return { ok: false, error: "Refused unsafe or operational memory." };
    writeAtomically(file, after);
    return { ok: true, bytes };
  }

  saveHandoff(text: string) {
    if (this.handoffPrefix === null) throw new Error("No handoff scope.");
    const stamp = new Date(this.now())
      .toISOString()
      .replace(/\.\d+Z$/, "Z")
      .replace(/:/g, "-");
    const base = `handoff/${this.handoffPrefix}${stamp}`;
    let path = `${base}.md`;
    for (let n = 2; statOrUndefined(join(this.dir, path)); n++)
      path = `${base}-${n}.md`;
    writeAtomically(this.resolve(path), `${text.trim()}\n`);
    return path;
  }

  removeHandoff(path: string) {
    const name = /^handoff\/([^/\\]+\.md)$/.exec(path)?.[1];
    if (!name || (HANDOFF_SCOPE.test(name) && !this.ownsHandoff(name)))
      throw new Error("Unsafe handoff path.");
    try {
      if (process.platform === "linux") {
        inDirectory(join(this.dir, "handoff"), false, (dir) =>
          unlinkSync(join(dir, name)),
        );
      } else unlinkSync(this.resolve(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function statOrUndefined(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}
