// Search adapted from pi-bot's transcript-recall.ts (ForgeZ, MIT), based on
// Pocket (Tanner Middleton, MIT). See THIRD_PARTY_NOTICES.md.
import type { DatabaseSync } from "node:sqlite";
import { safeMemoryText } from "./extract.js";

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
}

const RETENTION = 90 * 86_400_000;
const MAX_ENTRIES = 2000;
const OWNER = "bot=? AND channel=? AND chat_id=? AND sender_id=?";
function owner(scope: MemoryScope) {
  return [scope.bot, scope.channel, scope.chatId, scope.senderId];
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
        role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS transcript_owner ON transcripts(bot,channel,chat_id,sender_id,at,id);
      CREATE INDEX IF NOT EXISTS transcript_expiry ON transcripts(bot,at);
    `);
  }

  append(scope: MemoryScope, role: Role, text: string, nowMs: number) {
    if (Buffer.byteLength(text) > 8000 || !text.trim() || !safeMemoryText(text))
      return;
    const key = owner(scope);
    const inserted = this.db
      .prepare(
        "INSERT INTO transcripts(bot,channel,chat_id,sender_id,role,text,at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(...key, role, text, nowMs);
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
        `SELECT role,text,at FROM transcripts WHERE ${OWNER} AND id=? AND at>?`,
      )
      .get(...owner(scope), id, nowMs - RETENTION);
    if (!row || typeof row.text !== "string" || !safeMemoryText(row.text))
      return;
    return { id, role: row.role as Role, text: row.text, at: Number(row.at) };
  }

  search(
    scope: MemoryScope,
    query: string,
    nowMs: number,
    role?: Role,
  ): Entry[] {
    const matches = transcriptMatcher(query);
    const hits: Entry[] = [];
    const rows = this.db.prepare(
      `SELECT id,role,text,at FROM transcripts WHERE ${OWNER} AND at>? ORDER BY at DESC,id DESC LIMIT ${MAX_ENTRIES}`,
    );
    for (const row of rows.iterate(...owner(scope), nowMs - RETENTION)) {
      const { id, role: source, text, at } = row;
      if (role && role !== source) continue;
      if (typeof text === "string" && matches(text) && safeMemoryText(text)) {
        hits.push({
          id: Number(id),
          role: source as Role,
          text,
          at: Number(at),
        });
        if (hits.length === 8) break;
      }
    }
    return hits;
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
        `SELECT id,role,text,at FROM transcripts WHERE ${OWNER} AND at>? AND at>? AND id<? ORDER BY at DESC,id DESC LIMIT ?`,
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
