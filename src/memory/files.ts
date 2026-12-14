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
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, normalize, sep } from "node:path";
import { containsEntry, storable } from "./entries.js";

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
const HIT_TEXT_CAP = 300;
const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  score: number;
}

export type UpdateResult =
  { ok: true; bytes: number } | { ok: false; error: string };

function appendLine(before: string, line: string) {
  return `${before}${before && !before.endsWith("\n") ? "\n" : ""}${line}\n`;
}

function words(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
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
    const value = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(data, { stream: truncated });
    return truncated ? value + `\n[truncated at ${limit} bytes]` : value;
  } finally {
    closeSync(fd);
  }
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

  constructor(
    readonly dir: string,
    options: { now?: () => number; timezone?: string } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.timezone = options.timezone;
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
    const handoffs = listMarkdown(join(this.dir, "handoff"))
      .reverse()
      .map((name) => `handoff/${name}`);
    const daily = listMarkdown(join(this.dir, "daily"))
      .filter((name) => DAILY.test(name))
      .reverse()
      .map((name) => `daily/${name}`);
    return [MEMORY_FILE, PROFILE_FILE, ...handoffs, ...daily];
  }

  /**
   * Plain-text ranked search. A line scores by how many distinct query words
   * it contains (prefix match, so "migrat" finds "migrating"), then by
   * occurrences; ties keep file priority (MEMORY.md, PROFILE.md, newer handoffs, newer
   * daily notes) and line order.
   */
  searchHits(query: string, limit = 8): SearchHit[] {
    const terms = [...new Set(words(query))].filter(
      (term) => term.length >= 2 || /\d/.test(term),
    );
    if (!terms.length) return [];
    const hits: Array<SearchHit & { order: number }> = [];
    let order = 0;
    for (const path of this.files()) {
      let lines: string[];
      try {
        lines = this.read(path).split("\n");
      } catch {
        continue;
      }
      lines.forEach((text, index) => {
        order += 1;
        const tokens = words(text);
        if (!tokens.length) return;
        let distinct = 0;
        let count = 0;
        for (const term of terms) {
          const matches = tokens.filter((token) =>
            token.startsWith(term),
          ).length;
          if (matches) distinct += 1;
          count += matches;
        }
        if (!distinct) return;
        hits.push({
          path,
          line: index + 1,
          text: text.trim(),
          score: distinct * 100 + Math.min(count, 99),
          order,
        });
      });
    }
    hits.sort((a, b) => b.score - a.score || a.order - b.order);
    const cap = Math.max(1, Math.min(SEARCH_MAX_HITS, Math.floor(limit)));
    return hits.slice(0, cap).map(({ order: _order, ...hit }) => hit);
  }

  /** `path:line: text` lines, each and all capped. */
  search(query: string, limit = 8) {
    const out: string[] = [];
    let size = 0;
    for (const hit of this.searchHits(query, limit)) {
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

  /** Saves a session handoff summary as `handoff/<UTC timestamp>.md`. */
  saveHandoff(text: string) {
    const stamp = new Date(this.now())
      .toISOString()
      .replace(/\.\d+Z$/, "Z")
      .replace(/:/g, "-");
    let path = `handoff/${stamp}.md`;
    for (let n = 2; statOrUndefined(join(this.dir, path)); n++)
      path = `handoff/${stamp}-${n}.md`;
    writeAtomically(this.resolve(path), `${text.trim()}\n`);
    return path;
  }
}

function statOrUndefined(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}
