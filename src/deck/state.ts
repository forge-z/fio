import { hash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseFrame, relayUrl, SECRET, SERVER_ID } from "./protocol.js";

export type DeckSettings = {
  enabled: boolean;
  url: string;
  serverId: string;
  credential: string;
};

const settingsFile = (dir: string) => join(dir, "deck.json");

export function readDeckSettings(dir: string): DeckSettings | undefined {
  let raw: string;
  try {
    raw = readFileSync(settingsFile(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const settings = parseFrame(raw);
  if (
    typeof settings?.enabled !== "boolean" ||
    typeof settings.url !== "string" ||
    typeof settings.serverId !== "string" ||
    !SERVER_ID.test(settings.serverId) ||
    typeof settings.credential !== "string" ||
    !SECRET.test(settings.credential)
  )
    throw new Error("Invalid Deck relay settings.");
  return {
    enabled: settings.enabled,
    url: relayUrl(settings.url),
    serverId: settings.serverId,
    credential: settings.credential,
  };
}

export function writeDeckFile(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function saveDeckSettings(dir: string, settings: DeckSettings) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeDeckFile(settingsFile(dir), settings);
}

export type DeckStatus = { status: string; lastError?: string };

const connectorStates = new Set([
  "connecting",
  "connected",
  "disconnected",
  "not running",
  "disabled",
  "configuration error",
]);
const connectorErrors = new Set([
  "Deck settings are unreadable or invalid.",
  "Relay heartbeat timed out.",
  "Relay rejected the server ID or credential.",
  "Another connector is already using this server ID.",
  "Relay hostname did not resolve.",
  "Relay refused the connection.",
  "Relay TLS certificate could not be verified.",
  "Relay connection or TLS handshake failed.",
]);

export function countDeckDevices(db: DatabaseSync) {
  try {
    return (
      db
        .prepare(
          "SELECT count(*) AS count FROM deck_devices WHERE revoked_at IS NULL",
        )
        .get() as { count: number }
    ).count;
  } catch {
    return undefined;
  }
}

export function reportDeck(dir: string): DeckStatus {
  let enabled: boolean;
  try {
    enabled = readDeckSettings(dir)?.enabled ?? false;
  } catch {
    return {
      status: "configuration error",
      lastError: "Deck settings are unreadable or invalid.",
    };
  }
  if (!enabled) return { status: "disabled" };
  try {
    const value = parseFrame(
      readFileSync(join(dir, "deck-status.json"), "utf8"),
    );
    if (
      typeof value?.pid === "number" &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.status === "string" &&
      connectorStates.has(value.status)
    ) {
      process.kill(value.pid, 0);
      const error = value.lastError;
      return {
        status: value.status,
        ...(typeof error === "string"
          ? {
              lastError:
                connectorErrors.has(error) ||
                /^Relay returned HTTP \d{3} instead of upgrading to WebSocket\.$/.test(
                  error,
                ) ||
                /^Relay connection closed \(WebSocket \d{4}\)\.$/.test(error)
                  ? error
                  : "Recorded detail withheld.",
            }
          : {}),
      };
    }
  } catch {
    // No running connector has published its state.
  }
  return { status: "not running" };
}

export type TurnStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type DeckChat = {
  id: string;
  botId: string;
  createdAt: number;
  updatedAt: number;
  activity: number;
};
export type DeckMessage = {
  seq: number;
  chatId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  clientMessageId: string | null;
  turnId: number | null;
  status: TurnStatus | null;
};
type Device = { id: string; label: string; createdAt: number };
const digest = (value: string) => hash("sha256", value);
const page = 20;

export class DeckState {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "fio.sqlite"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS deck_pair_codes (
          digest TEXT PRIMARY KEY, server_id TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS deck_devices (
          id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
          server_id TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS deck_chats (
          id TEXT PRIMARY KEY, bot TEXT NOT NULL, createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL, activity INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS deck_chats_activity ON deck_chats(activity DESC);
        CREATE INDEX IF NOT EXISTS deck_chats_bot ON deck_chats(bot, activity DESC);
        CREATE TABLE IF NOT EXISTS deck_messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, chatId TEXT NOT NULL REFERENCES deck_chats(id),
          role TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL, clientMessageId TEXT,
          turnId INTEGER, status TEXT, UNIQUE(chatId, clientMessageId)
        );
        CREATE INDEX IF NOT EXISTS deck_messages_chat ON deck_messages(chatId, seq);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private get<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  issueCode(serverId: string, now = Date.now()) {
    const code = randomBytes(12).toString("base64url");
    this.run("DELETE FROM deck_pair_codes WHERE expires_at <= ?", now);
    this.run(
      "INSERT INTO deck_pair_codes VALUES (?, ?, ?)",
      digest(code),
      serverId,
      now + 5 * 60_000,
    );
    return `${serverId}.${code}`;
  }

  pair(serverId: string, code: string, label: string, now = Date.now()) {
    return this.transaction(() => {
      const used = this.run(
        "DELETE FROM deck_pair_codes WHERE digest=? AND server_id=? AND expires_at>?",
        digest(code),
        serverId,
        now,
      );
      if (!used.changes) return;
      const token = randomBytes(32).toString("base64url");
      const device = { id: randomUUID(), label, createdAt: now };
      this.run(
        "INSERT INTO deck_devices(id, digest, label, server_id, created_at) VALUES (?, ?, ?, ?, ?)",
        device.id,
        digest(token),
        device.label,
        serverId,
        now,
      );
      return { device, token };
    });
  }

  device(serverId: string, token: string) {
    return this.get<Device>(
      "SELECT id, label, created_at AS createdAt FROM deck_devices WHERE digest=? AND server_id=? AND revoked_at IS NULL",
      digest(token),
      serverId,
    );
  }

  devices() {
    return this.all<Device>(
      "SELECT id, label, created_at AS createdAt FROM deck_devices WHERE revoked_at IS NULL ORDER BY created_at, id",
    );
  }

  revoke(id: string) {
    return !!this.run(
      "UPDATE deck_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
      Date.now(),
      id,
    ).changes;
  }

  recover() {
    this.run(
      "UPDATE deck_messages SET status='interrupted' WHERE status IN ('queued', 'running')",
    );
  }

  chat(id: string) {
    return this.get<DeckChat>(
      "SELECT id, bot AS botId, createdAt, updatedAt, activity FROM deck_chats WHERE id=?",
      id,
    );
  }

  create(botId: string) {
    const id = `deck:${randomUUID()}`;
    const now = Date.now();
    this.run(
      "INSERT INTO deck_chats VALUES (?, ?, ?, ?, (SELECT coalesce(max(activity), 0)+1 FROM deck_chats))",
      id,
      botId,
      now,
      now,
    );
    return this.chat(id)!;
  }

  chats(allowed: string[], botId: string | undefined, before: number) {
    if (!allowed.length || (botId && !allowed.includes(botId)))
      return { items: [], nextCursor: null };
    const bots = botId ? [botId] : allowed;
    const rows = this.all<DeckChat>(
      `SELECT id, bot AS botId, createdAt, updatedAt, activity FROM deck_chats WHERE bot IN (${bots.map(() => "?").join(",")})
       AND activity < ? ORDER BY activity DESC LIMIT ?`,
      ...bots,
      before,
      page + 1,
    );
    return {
      items: rows.slice(0, page),
      nextCursor: rows.length > page ? rows[page - 1]!.activity : null,
    };
  }

  messages(chatId: string, after: number) {
    const rows = this.all<DeckMessage>(
      "SELECT * FROM deck_messages WHERE chatId=? AND seq>? ORDER BY seq LIMIT ?",
      chatId,
      after,
      page + 1,
    );
    return {
      items: rows.slice(0, page),
      nextCursor: rows.length > page ? rows[page - 1]!.seq : null,
    };
  }

  active(chatId: string) {
    return this.get<DeckMessage>(
      "SELECT * FROM deck_messages WHERE chatId=? AND status IN ('queued', 'running') ORDER BY seq DESC LIMIT 1",
      chatId,
    );
  }

  latestTurn(chatId: string) {
    return this.get<DeckMessage>(
      "SELECT * FROM deck_messages WHERE chatId=? AND role='user' ORDER BY seq DESC LIMIT 1",
      chatId,
    );
  }

  send(chatId: string, clientMessageId: string, text: string) {
    return this.transaction(() => {
      const existing = this.get<DeckMessage>(
        "SELECT * FROM deck_messages WHERE chatId=? AND clientMessageId=?",
        chatId,
        clientMessageId,
      );
      if (existing) return { message: existing, duplicate: true };
      if (this.active(chatId)) return;
      const message = this.append(
        chatId,
        "user",
        text,
        clientMessageId,
        null,
        "queued",
      );
      return { message, duplicate: false };
    });
  }

  private append(
    chatId: string,
    role: DeckMessage["role"],
    text: string,
    clientMessageId: string | null,
    turnId: number | null,
    status: TurnStatus | null,
  ) {
    const now = Date.now();
    const message = this.get<DeckMessage>(
      "INSERT INTO deck_messages(chatId, role, text, createdAt, clientMessageId, turnId, status) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
      chatId,
      role,
      text,
      now,
      clientMessageId,
      turnId,
      status,
    )!;
    this.run(
      "UPDATE deck_chats SET updatedAt=?, activity=(SELECT max(activity)+1 FROM deck_chats) WHERE id=?",
      now,
      chatId,
    );
    return message;
  }

  transition(
    chatId: string,
    turnId: number,
    status: TurnStatus,
    text?: string,
  ) {
    return this.transaction(() => {
      const changed = this.run(
        "UPDATE deck_messages SET status=? WHERE chatId=? AND seq=? AND status IN ('queued', 'running')",
        status,
        chatId,
        turnId,
      );
      if (!changed.changes) return;
      return {
        message: text
          ? this.append(chatId, "assistant", text, null, turnId, null)
          : undefined,
      };
    });
  }
}
