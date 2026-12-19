// Search adapted from pi-bot's transcript-recall.ts (ForgeZ, MIT), based on
// Pocket (Tanner Middleton, MIT). See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { memoryTerms, safeMemoryText } from "./extract.js";

export interface MemoryScope {
  bot: string;
  channel: string;
  chatId: string;
  senderId: string;
}

type Role = "user" | "assistant";
interface Entry {
  id: number;
  role: Role;
  text: string;
  at: number;
  cronId?: number;
}

interface TimeRange {
  since?: number;
  until?: number;
}

const RETENTION = 90 * 86_400_000;
const MAX_ENTRIES = 2000;
const OWNER = "bot=? AND channel=? AND chat_id=? AND sender_id=?";
function owner(scope: MemoryScope) {
  return [scope.bot, scope.channel, scope.chatId, scope.senderId];
}

function browseArgs(scope: MemoryScope, nowMs: number, range: TimeRange) {
  return [
    ...owner(scope),
    Math.max(nowMs - RETENTION + 1, range.since ?? -Infinity),
    range.until ?? Number.MAX_SAFE_INTEGER,
  ];
}

function visibleEntry(row: Record<string, SQLOutputValue>): Entry | undefined {
  const { id, role, text, at, cron_id: cronId } = row;
  if (typeof text !== "string" || !safeMemoryText(text)) return;
  return {
    id: Number(id),
    role: role as Role,
    text,
    at: Number(at),
    ...(cronId !== null && { cronId: Number(cronId) }),
  };
}

function normalize(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

export function transcriptMatcher(query: string) {
  const words = normalize(query).trim().split(/\s+/);
  return (text: string) => {
    const line = normalize(text);
    return !!words[0] && words.every((word) => line.includes(word));
  };
}

export class Transcript {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot TEXT NOT NULL, channel TEXT NOT NULL, chat_id TEXT NOT NULL, sender_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL, at INTEGER NOT NULL,
        cron_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS transcript_owner ON transcripts(bot,channel,chat_id,sender_id,at,id);
      CREATE INDEX IF NOT EXISTS transcript_expiry ON transcripts(bot,at);
    `);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('transcripts') WHERE name='cron_id'",
        )
        .get()
    )
      db.exec("ALTER TABLE transcripts ADD COLUMN cron_id INTEGER");
  }

  append(
    scope: MemoryScope,
    role: Role,
    text: string,
    nowMs: number,
    cronId?: number,
  ) {
    if (Buffer.byteLength(text) > 8000 || !text.trim() || !safeMemoryText(text))
      return;
    const key = owner(scope);
    const inserted = this.db
      .prepare(
        "INSERT INTO transcripts(bot,channel,chat_id,sender_id,role,text,at,cron_id) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(...key, role, text, nowMs, cronId ?? null);
    this.db
      .prepare(
        `DELETE FROM transcripts WHERE id IN (
          SELECT id FROM transcripts WHERE ${OWNER} ORDER BY at DESC,id DESC LIMIT -1 OFFSET ${MAX_ENTRIES}
        )`,
      )
      .run(...key);
    return Number(inserted.lastInsertRowid);
  }

  read(scope: MemoryScope, id: number, nowMs: number): Entry | undefined {
    const row = this.db
      .prepare(
        `SELECT id,role,text,at,cron_id FROM transcripts WHERE ${OWNER} AND id=? AND at>?`,
      )
      .get(...owner(scope), id, nowMs - RETENTION);
    return row && visibleEntry(row);
  }

  around(scope: MemoryScope, id: number, nowMs: number, range: TimeRange) {
    const anchor = this.read(scope, id, nowMs);
    if (
      !anchor ||
      anchor.at < (range.since ?? -Infinity) ||
      anchor.at >= (range.until ?? Infinity)
    )
      return [];
    const neighbor = (older: boolean) => {
      const op = older ? "<" : ">";
      const order = older ? "DESC" : "ASC";
      const rows = this.db.prepare(
        `SELECT id,role,text,at,cron_id FROM transcripts WHERE ${OWNER}
         AND at>=? AND at<? AND (at,id)${op}(?,?) ORDER BY at ${order},id ${order}`,
      );
      for (const row of rows.iterate(
        ...browseArgs(scope, nowMs, range),
        anchor.at,
        anchor.id,
      )) {
        const entry = visibleEntry(row);
        if (entry) return entry;
      }
    };
    return [neighbor(true), anchor, neighbor(false)];
  }

  search(
    scope: MemoryScope,
    query: string,
    nowMs: number,
    role?: Role,
    range: TimeRange = {},
  ): Entry[] {
    const matches = transcriptMatcher(query);
    const hits: Entry[] = [];
    const rows = this.db.prepare(
      `SELECT id,role,text,at,cron_id FROM transcripts WHERE ${OWNER} AND at>=? AND at<? ORDER BY at DESC,id DESC LIMIT ${MAX_ENTRIES}`,
    );
    for (const row of rows.iterate(...browseArgs(scope, nowMs, range))) {
      if (role && role !== row.role) continue;
      if (typeof row.text !== "string" || !matches(row.text)) continue;
      const entry = visibleEntry(row);
      if (!entry) continue;
      hits.push(entry);
      if (hits.length === 8) break;
    }
    return hits;
  }

  relevant(
    scope: MemoryScope,
    query: string,
    beforeId: number,
    nowMs: number,
    reset: { at: number; id: number },
    numberedOnly = false,
    includeSource?: (id: number) => boolean,
  ) {
    const terms = memoryTerms(query, true).slice(0, 32);
    if (!terms.length) return [];
    const numbers = terms.filter((term) => /^\p{N}+$/u.test(term));
    const references = numbers.filter((term) => term.length > 1);
    const subjects = terms.filter((term) => !numbers.includes(term));
    if (numberedOnly && !references.length) return [];
    const requiredNumbers = references.length ? references : numbers;
    const minimumOverlap = references.length
      ? 0
      : Math.ceil((2 * subjects.length) / 3);
    const hits: { id: number; role: Role; text: string; score: number }[] = [];
    const rows = this.db.prepare(
      `SELECT id,role,text FROM transcripts WHERE ${OWNER} AND cron_id IS NULL
       AND at>? AND id>? AND id<? ORDER BY at DESC,id DESC LIMIT ${MAX_ENTRIES}`,
    );
    for (const { id, role, text } of rows.iterate(
      ...owner(scope),
      Math.max(nowMs - RETENTION, reset.at),
      reset.id,
      beforeId,
    )) {
      if (typeof text !== "string") continue;
      const words = new Set(memoryTerms(text, true));
      const matches = subjects.filter((term) => words.has(term));
      if (
        matches.length < minimumOverlap ||
        (requiredNumbers.length > 0 &&
          !requiredNumbers.some((term) => words.has(term))) ||
        !safeMemoryText(text)
      )
        continue;
      if (includeSource && !includeSource(Number(id))) continue;
      const anchors = requiredNumbers.length ? requiredNumbers : matches;
      let start = 0;
      for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)) {
        if (!anchors.includes(memoryTerms(match[0], true)[0])) continue;
        start = Math.max(0, match.index - 80);
        if (/[\uDC00-\uDFFF]/u.test(text[start])) start--;
        break;
      }
      const excerpt = Array.from(text.slice(start)).slice(0, 400).join("");
      hits.push({
        id: Number(id),
        role: role as Role,
        text:
          (start ? "…" : "") +
          excerpt +
          (start + excerpt.length < text.length ? "…" : ""),
        score: matches.length,
      });
    }
    return hits
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ id, role, text }) => ({ id, role, text }));
  }

  cronDeliveries(
    scope: MemoryScope,
    before: number,
    through: number,
    after: number,
    since: number,
  ) {
    const key = owner(scope);
    return this.db
      .prepare(
        `SELECT id,text,at,cron_id FROM transcripts WHERE ${OWNER}
         AND cron_id IS NOT NULL AND at>? AND id<=? AND id>max(?,coalesce(
           (SELECT max(id) FROM transcripts WHERE ${OWNER} AND role='user' AND id<?),0
         ))
         ORDER BY id DESC LIMIT 3`,
      )
      .all(...key, since, through, after, ...key, before)
      .flatMap(({ id, text, at, cron_id }) =>
        typeof text === "string" && safeMemoryText(text)
          ? [{ id: Number(id), text, at: Number(at), cronId: Number(cron_id) }]
          : [],
      );
  }

  /** Newest retained entries after `sinceMs` and before entry `beforeId`, newest first. */
  recent(
    scope: MemoryScope,
    sinceMs: number,
    beforeId: number,
    nowMs: number,
    limit: number,
  ): Entry[] {
    const rows = this.db
      .prepare(
        `SELECT id,role,text,at FROM transcripts WHERE ${OWNER} AND cron_id IS NULL AND at>? AND at>? AND id<? ORDER BY at DESC,id DESC LIMIT ?`,
      )
      .all(...owner(scope), sinceMs, nowMs - RETENTION, beforeId, limit);
    return rows.flatMap(({ id, role, text, at }) =>
      typeof text === "string" && safeMemoryText(text)
        ? [{ id: Number(id), role: role as Role, text, at: Number(at) }]
        : [],
    );
  }

  forget(scope: MemoryScope, query?: string): number {
    const key = owner(scope);
    if (query === undefined)
      return Number(
        this.db.prepare(`DELETE FROM transcripts WHERE ${OWNER}`).run(...key)
          .changes,
      );
    const matches = transcriptMatcher(query);
    const ids = [];
    for (const row of this.db
      .prepare(`SELECT id,text FROM transcripts WHERE ${OWNER}`)
      .iterate(...key)) {
      if (matches(String(row.text))) ids.push(row.id);
    }
    if (!ids.length) return 0;
    return Number(
      this.db
        .prepare(
          `DELETE FROM transcripts WHERE ${OWNER} AND id IN (SELECT value FROM json_each(?))`,
        )
        .run(...key, JSON.stringify(ids)).changes,
    );
  }

  prune(bot: string, nowMs: number) {
    return Number(
      this.db
        .prepare("DELETE FROM transcripts WHERE bot=? AND at<=?")
        .run(bot, nowMs - RETENTION).changes,
    );
  }
}
