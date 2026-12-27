import type {
  ChannelId,
  InboundMessage,
  WhatsAppFormat,
} from "./channels/channel.js";
import type { Choices } from "./agents/options.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { transcriptMatcher } from "./memory/transcript.js";

const PREFERENCES_CHAT_INDEX =
  "CREATE INDEX IF NOT EXISTS chat_preferences_chat ON chat_preferences (bot, chat_id)";

/**
 * SQLite state for every bot in this process. One file, a `bot` column on
 * each table. Synchronous on purpose: every statement is tiny.
 */
const KV_SCHEMA = `CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`;
const SCHEMA = `
${KV_SCHEMA}
CREATE TABLE IF NOT EXISTS chats (
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (bot, chat_id)
);
CREATE TABLE IF NOT EXISTS chat_preferences (
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT '',
  model TEXT,
  effort TEXT,
  PRIMARY KEY (bot, chat_id, harness)
);
${PREFERENCES_CHAT_INDEX};
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  cron TEXT,
  timezone TEXT,
  next_run INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(bot,next_run);
CREATE TABLE IF NOT EXISTS agent_runs (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  schedule_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  trigger TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  duration_ms INTEGER,
  timeout_minutes INTEGER,
  result TEXT,
  error TEXT,
  usage TEXT,
  session_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_active ON agent_runs(schedule_id)
  WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS agent_runs_queue ON agent_runs(bot,id) WHERE state='queued';
CREATE INDEX IF NOT EXISTS agent_runs_chat ON agent_runs(bot,chat_id,id);
CREATE INDEX IF NOT EXISTS agent_runs_schedule ON agent_runs(schedule_id,id);
CREATE INDEX IF NOT EXISTS agent_runs_retention ON agent_runs(bot,updated_at)
  WHERE state NOT IN ('queued','running');
CREATE TABLE IF NOT EXISTS schedule_grants (
  digest TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  timezone TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  context_used INTEGER,
  context_size INTEGER,
  ended_at INTEGER,
  end_reason TEXT,
  harness TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_chat ON sessions (bot, chat_id, active);
CREATE INDEX IF NOT EXISTS sessions_native ON sessions (bot, chat_id, session_id);
CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS handoffs_chat ON handoffs (bot, chat_id, id);
CREATE TABLE IF NOT EXISTS inbound (
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  channel TEXT,
  payload TEXT,
  state TEXT NOT NULL DEFAULT 'done',
  PRIMARY KEY (bot, chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS inbound_retention ON inbound (bot, received_at);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to TEXT,
  wa_format TEXT,
  schedule_id INTEGER,
  telegram_sender_ids TEXT,
  thread_id INTEGER,
  channel TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  result TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (bot, state);
CREATE INDEX IF NOT EXISTS outbox_retention ON outbox (bot, updated_at)
  WHERE state NOT IN ('pending','sending');
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  options TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  choice TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS approvals_retention ON approvals (bot, COALESCE(resolved_at, created_at))
  WHERE state <> 'pending';
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  prompt_chars INTEGER NOT NULL,
  reply_chars INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  context_used INTEGER,
  context_size INTEGER,
  stop_reason TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS turns_window ON turns (bot, started_at);
CREATE INDEX IF NOT EXISTS turns_chat_window ON turns (bot, chat_id, started_at);
CREATE INDEX IF NOT EXISTS turns_latest ON turns (bot, chat_id, session_id, id)
  WHERE kind='turn';
CREATE TABLE IF NOT EXISTS team_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot TEXT NOT NULL,
  requester_bot TEXT NOT NULL,
  requester_chat_id TEXT NOT NULL,
  requester_thread_id INTEGER,
  requester_channel TEXT NOT NULL,
  requester_senders TEXT,
  target_bot TEXT NOT NULL,
  task TEXT NOT NULL,
  path TEXT NOT NULL,
  parent_task_id INTEGER,
  state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','done','failed','cancelled')),
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS team_tasks_origin ON team_tasks (bot, requester_chat_id, state, id);
CREATE INDEX IF NOT EXISTS team_tasks_target ON team_tasks (target_bot, state, id);
CREATE INDEX IF NOT EXISTS team_tasks_parent ON team_tasks (parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_tasks_retention ON team_tasks (bot, updated_at) WHERE state <> 'open';
`;

// Nullable additions only. Rows written before the upgrade retain a NULL source.
export const TELEMETRY_COLUMNS = {
  usage_source: "TEXT",
  cached_read_tokens: "INTEGER",
  cached_write_tokens: "INTEGER",
  thought_tokens: "INTEGER",
  harness_family: "TEXT",
  model_label: "TEXT",
  session_cost_usd: "REAL",
};

export function turnColumns(db: DatabaseSync) {
  return new Set(
    db
      .prepare("PRAGMA table_info(turns)")
      .all()
      .map((row) => row.name),
  );
}

export type TeamTaskState = "open" | "done" | "failed" | "cancelled";

export interface TeamTaskRow {
  id: number;
  bot: string;
  requester_bot: string;
  requester_chat_id: string;
  requester_thread_id: number | null;
  requester_channel: ChannelId;
  requester_senders: string | null;
  requester_session: number | null;
  requester_scope: string | null;
  target_bot: string;
  task: string;
  path: string;
  parent_task_id: number | null;
  state: TeamTaskState;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface SessionRow {
  id: number;
  bot: string;
  chat_id: string;
  session_id: string;
  created_at: number;
  last_used_at: number;
  turns: number;
  active: number;
  context_used: number | null;
  context_size: number | null;
}

export interface TurnRecord {
  bot: string;
  chatId: string;
  sessionId?: string;
  kind: "turn" | "handoff";
  startedAt: number;
  durationMs: number;
  promptChars: number;
  replyChars: number;
  usageSource?: string;
  harnessFamily?: string;
  modelLabel?: string;
  sessionCostUsd?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  stopReason?: string;
  error?: string;
}

export const telegramResetKey = (bot: string) => "telegram:offset-reset:" + bot;
const legacyInboundKey = (bot: string) => "telegram:legacy-inbound:" + bot;

// Unscoped rows predate identity tracking. Bind them once, so a rollback
// recognizes them without rewriting queued payloads or their primary keys.
function bindLegacyInbound(db: DatabaseSync, bot: string, previous?: string) {
  db.prepare(
    `INSERT OR IGNORE INTO kv (key,value)
    VALUES (?,COALESCE((SELECT value FROM kv WHERE key=?),?))`,
  ).run(legacyInboundKey(bot), `telegram:bot-id:${bot}`, previous ?? "unknown");
}

export type TelegramReset = { target: string; previous?: string };

// Setup must not open Store (which also runs startup recovery). Roll back
// the markers if publishing the credentials or config fails.
export function publishWithTelegramResets<T>(
  file: string,
  resets: ReadonlyMap<string, TelegramReset>,
  publish: () => T,
) {
  if (!resets.size || !existsSync(file)) return publish();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return transaction(db, () => {
      db.exec(KV_SCHEMA);
      const mark = db.prepare(
        "INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      );
      for (const [bot, reset] of resets) {
        bindLegacyInbound(db, bot, reset.previous);
        mark.run(telegramResetKey(bot), reset.target);
      }
      return publish();
    });
  } finally {
    db.close();
  }
}

function inboundKey(messageId: string, telegramBotId?: string) {
  return telegramBotId ? `telegram:${telegramBotId}:${messageId}` : messageId;
}

/** kv key naming the harness that owned a bot's pre-profile rows. */
export const legacyHarnessKey = (bot: string) => "harness-legacy:" + bot;
/** kv key holding the time of a chat's last /new or /model reset. */
const chatResetKey = (bot: string, chatId: string) =>
  "chat-reset:" + JSON.stringify([bot, chatId]);
const chatResetTranscriptKey = (bot: string, chatId: string) =>
  "chat-reset-transcript:" + JSON.stringify([bot, chatId]);
/** Session end reasons that start a chat over on every account. */
const CHAT_RESETS = ["/new", "preferences reset"];

export function transaction<T>(db: DatabaseSync, work: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export class Store {
  readonly db: DatabaseSync;

  constructor(readonly file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    for (const [name, type] of Object.entries({
      channel: "TEXT",
      payload: "TEXT",
      state: "TEXT NOT NULL DEFAULT 'done'",
    }))
      if (
        !this.get(
          "SELECT 1 FROM pragma_table_info('inbound') WHERE name=?",
          name,
        )
      )
        this.db.exec(`ALTER TABLE inbound ADD COLUMN ${name} ${type}`);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS inbound_active ON inbound(bot,channel,state) WHERE state IN ('queued','running')",
    );
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='routine'",
      )
    )
      this.db.exec(
        "ALTER TABLE agent_runs ADD COLUMN routine INTEGER NOT NULL DEFAULT 0",
      );
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='timeout_minutes'",
      )
    )
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN timeout_minutes INTEGER");
    for (const [column, type] of Object.entries({
      kind: "TEXT NOT NULL DEFAULT 'reminder' CHECK(kind IN ('agent','reminder'))",
      model: "TEXT",
      effort: "TEXT",
      window_json: "TEXT",
    }))
      if (
        !this.get(
          "SELECT 1 FROM pragma_table_info('schedules') WHERE name=?",
          column,
        )
      )
        this.db.exec(`ALTER TABLE schedules ADD COLUMN ${column} ${type}`);
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('schedules') WHERE name='paused'",
      )
    )
      this.db.exec(
        "ALTER TABLE schedules ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1))",
      );
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='window_bot_id'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN window_bot_id TEXT");
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='schedule_id'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN schedule_id INTEGER");
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='telegram_sender_ids'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN telegram_sender_ids TEXT");
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='channel'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN channel TEXT");
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='thread_id'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN thread_id INTEGER");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS outbox_schedule ON outbox(schedule_id,state) WHERE schedule_id IS NOT NULL",
    );
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='agent_run_id'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN agent_run_id INTEGER");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS outbox_agent_run ON outbox(agent_run_id) WHERE agent_run_id IS NOT NULL",
    );
    // Keep agent Markdown distinct from menus after restart. Legacy rows stay literal.
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='wa_format'",
      )
    )
      this.db.exec("ALTER TABLE outbox ADD COLUMN wa_format TEXT");
    for (const [name, type] of Object.entries({
      requester_session: "INTEGER",
      requester_scope: "TEXT",
    }))
      if (
        !this.get(
          "SELECT 1 FROM pragma_table_info('team_tasks') WHERE name=?",
          name,
        )
      )
        this.db.exec(`ALTER TABLE team_tasks ADD COLUMN ${name} ${type}`);
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('outbox') WHERE name='team_task_id'",
      )
    )
      transaction(this.db, () => {
        this.db.exec("ALTER TABLE outbox ADD COLUMN team_task_id INTEGER");
        // Old deliveries have no session or gateway proof. Quarantine exact
        // legacy results only; never infer a deliverable ID from message text.
        this
          .run(`UPDATE outbox SET state='failed', result='Unverified legacy team delivery'
          WHERE state='pending' AND schedule_id IS NULL AND EXISTS (
            SELECT 1 FROM team_tasks t WHERE t.bot=outbox.bot
              AND t.requester_chat_id=outbox.chat_id AND t.requester_thread_id IS outbox.thread_id
              AND outbox.text IN (
                'Teammate ' || t.target_bot || ' (task #' || t.id || '):' || char(10,10) || t.result,
                'Teammate ' || t.target_bot || ' failed task #' || t.id || '.'
              ))`);
      });
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS outbox_team_task ON outbox(team_task_id) WHERE team_task_id IS NOT NULL",
    );
    const columns = turnColumns(this.db);
    for (const [name, type] of Object.entries(TELEMETRY_COLUMNS))
      if (!columns.has(name))
        this.db.exec(`ALTER TABLE turns ADD COLUMN ${name} ${type}`);
    // A row caught mid-send by a crash may have reached the chat: never resend it.
    this.run(
      "UPDATE outbox SET state='uncertain', result='interrupted while sending' WHERE state='sending' AND schedule_id IS NULL",
    );
    // An approval cannot outlive the agent process that asked for it.
    this.run("UPDATE approvals SET state='expired' WHERE state='pending'");
    // An in-flight async team delegation cannot survive a process restart.
    const restartAt = Date.now();
    this.run(
      "UPDATE team_tasks SET state='failed', error='interrupted by restart', updated_at=?, completed_at=? WHERE state='open'",
      restartAt,
      restartAt,
    );
    // Sessions and chat choices belong to one harness profile ('' = legacy).
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('sessions') WHERE name='harness'",
      )
    )
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN harness TEXT NOT NULL DEFAULT ''",
      );
    if (
      !this.get(
        "SELECT 1 FROM pragma_table_info('chat_preferences') WHERE name='harness'",
      )
    )
      transaction(this.db, () =>
        this.db
          .exec(`ALTER TABLE chat_preferences RENAME TO chat_preferences_legacy;
          CREATE TABLE chat_preferences (bot TEXT NOT NULL, chat_id TEXT NOT NULL,
            harness TEXT NOT NULL DEFAULT '', model TEXT, effort TEXT,
            PRIMARY KEY (bot, chat_id, harness));
          INSERT INTO chat_preferences (bot, chat_id, model, effort)
            SELECT bot, chat_id, model, effort FROM chat_preferences_legacy;
          DROP TABLE chat_preferences_legacy;
          ${PREFERENCES_CHAT_INDEX};`),
      );
  }

  private readonly harnesses = new Map<string, string>();

  /** Scopes this bot's sessions and chat choices to one harness profile.
   * Rows from before profile tracking belong to the profile recorded by the
   * first offline switch, otherwise to the first bound profile. */
  bindHarness(bot: string, harness: string) {
    if (!harness) throw new Error("Invalid harness key.");
    transaction(this.db, () => {
      const owner =
        this.get<{ value: string }>(
          "SELECT value FROM kv WHERE key=?",
          legacyHarnessKey(bot),
        )?.value || harness;
      this.run(
        "UPDATE sessions SET harness=? WHERE bot=? AND harness=''",
        owner,
        bot,
      );
      this.run(
        "INSERT OR IGNORE INTO chat_preferences (bot, chat_id, harness, model, effort) SELECT bot, chat_id, ?, model, effort FROM chat_preferences WHERE bot=? AND harness=''",
        owner,
        bot,
      );
      this.run("DELETE FROM chat_preferences WHERE bot=? AND harness=''", bot);
      this.run("DELETE FROM kv WHERE key=?", legacyHarnessKey(bot));
    });
    this.harnesses.set(bot, harness);
  }

  private harnessOf(bot: string) {
    return this.harnesses.get(bot) ?? "";
  }

  close() {
    this.db.close();
  }

  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  get<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }

  getKv(key: string) {
    return this.get<{ value: string }>("SELECT value FROM kv WHERE key=?", key)
      ?.value;
  }

  setKv(key: string, value: string) {
    this.run(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key,
      value,
    );
  }

  /** Called only after Telegram accepts the token, before admitting the batch. */
  syncTelegramBot(bot: string, id: string, reset: boolean) {
    transaction(this.db, () => {
      if (reset) {
        bindLegacyInbound(this.db, bot);
        this.setKv(`telegram:offset:${bot}`, "0");
        // Setup may have staged another swap while getUpdates was in flight.
        this.run(
          "DELETE FROM kv WHERE key=? AND value=?",
          telegramResetKey(bot),
          id,
        );
      }
      this.setKv(`telegram:bot-id:${bot}`, id);
    });
  }

  hasInbound(
    bot: string,
    chatId: string,
    messageId: string,
    telegramBotId?: string,
  ) {
    const seen = (key: string) =>
      !!this.get(
        "SELECT 1 FROM inbound WHERE bot=? AND chat_id=? AND message_id=?",
        bot,
        chatId,
        key,
      );
    if (seen(inboundKey(messageId, telegramBotId))) return true;
    if (!telegramBotId || !seen(messageId)) return false;
    const owner = this.getKv(legacyInboundKey(bot));
    return owner === undefined || owner === telegramBotId;
  }

  /** Records an inbound id and, for an agent turn, its queued payload. */
  markInbound(
    bot: string,
    chatId: string,
    messageId: string,
    now: number,
    message?: InboundMessage,
    telegramBotId = message?.telegramBotId,
  ) {
    const result = this.run(
      "INSERT OR IGNORE INTO inbound (bot, chat_id, message_id, received_at, channel, payload, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
      bot,
      chatId,
      inboundKey(messageId, telegramBotId),
      now,
      message?.channel ?? null,
      message ? JSON.stringify(message) : null,
      message ? "queued" : "done",
    );
    return result.changes > 0;
  }

  recoverInbound(bot: string, channel: ChannelId) {
    const interrupted = this.run(
      "UPDATE inbound SET state='uncertain', payload=NULL WHERE bot=? AND channel=? AND state='running'",
      bot,
      channel,
    ).changes;
    const queued = this.all<{ payload: string }>(
      "SELECT payload FROM inbound WHERE bot=? AND channel=? AND state='queued' ORDER BY rowid",
      bot,
      channel,
    ).map(({ payload }) => JSON.parse(payload) as InboundMessage);
    return { interrupted, queued };
  }

  transitionInbound(
    bot: string,
    batch: InboundMessage[],
    from: "queued" | "running",
    to: "running" | "done",
  ) {
    for (const message of batch) {
      const { changes } = this.run(
        "UPDATE inbound SET state=?, payload=CASE WHEN ?='done' THEN NULL ELSE payload END WHERE bot=? AND chat_id=? AND message_id=? AND state=?",
        to,
        to,
        bot,
        message.chatId,
        inboundKey(message.messageId, message.telegramBotId),
        from,
      );
      if (!changes) throw new Error("Interactive inbox transition failed.");
    }
  }

  touchChat(bot: string, chatId: string, channel: string, now: number) {
    this.run(
      `INSERT INTO chats (bot, chat_id, channel, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot, chat_id) DO UPDATE SET last_seen_at=excluded.last_seen_at`,
      bot,
      chatId,
      channel,
      now,
      now,
    );
  }

  pruneHistory(bot: string, now = Date.now()) {
    const recent = now - 30 * 86_400_000;
    const history = now - 90 * 86_400_000;
    transaction(this.db, () => {
      this.run(
        "DELETE FROM inbound WHERE bot=? AND received_at<? AND state NOT IN ('queued','running')",
        bot,
        recent,
      );
      this.run("DELETE FROM turns WHERE bot=? AND started_at<?", bot, history);
      this.run(
        "DELETE FROM outbox WHERE bot=? AND updated_at<? AND state NOT IN ('pending','sending')",
        bot,
        recent,
      );
      this.run(
        "DELETE FROM approvals WHERE bot=? AND COALESCE(resolved_at,created_at)<? AND state <> 'pending'",
        bot,
        recent,
      );
      this.run(
        "DELETE FROM agent_runs WHERE bot=? AND updated_at<? AND state NOT IN ('queued','running')",
        bot,
        history,
      );
      this.run(
        "DELETE FROM team_tasks WHERE bot=? AND updated_at<? AND state <> 'open'",
        bot,
        history,
      );
    });
  }

  enqueue(
    bot: string,
    chatId: string,
    text: string,
    replyTo?: string,
    now = Date.now(),
    scheduleId?: number,
    telegramSenderIds?: string[],
    channel?: ChannelId,
    threadId?: number,
    waFormat?: WhatsAppFormat,
  ) {
    const result = this.run(
      "INSERT INTO outbox (bot, chat_id, text, reply_to, created_at, updated_at, schedule_id, telegram_sender_ids, channel, thread_id, wa_format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      bot,
      chatId,
      text,
      replyTo ?? null,
      now,
      now,
      scheduleId ?? null,
      telegramSenderIds?.join(",") ?? null,
      scheduleId !== undefined && bot.startsWith("wa:")
        ? "whatsapp"
        : scheduleId !== undefined || telegramSenderIds
          ? "telegram"
          : (channel ?? null),
      threadId ?? null,
      waFormat ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  /** Unbound readers (tools, tests) see the latest row of any profile. */
  private scope(bot: string) {
    const harness = this.harnesses.get(bot);
    return harness === undefined
      ? { sql: "", args: [] as string[] }
      : { sql: " AND harness=?", args: [harness] };
  }

  preferences(bot: string, chatId: string): Choices {
    const scope = this.scope(bot);
    const row = this.get<{ model: string | null; effort: string | null }>(
      `SELECT model, effort FROM chat_preferences WHERE bot=? AND chat_id=?${scope.sql} ORDER BY rowid DESC LIMIT 1`,
      bot,
      chatId,
      ...scope.args,
    );
    return {
      ...(row?.model ? { model: row.model } : {}),
      ...(row?.effort ? { effort: row.effort } : {}),
    };
  }

  savePreferences(bot: string, chatId: string, choices: Choices) {
    this.run(
      `INSERT INTO chat_preferences(bot,chat_id,harness,model,effort) VALUES(?,?,?,?,?)
       ON CONFLICT(bot,chat_id,harness) DO UPDATE SET model=excluded.model, effort=excluded.effort`,
      bot,
      chatId,
      this.harnessOf(bot),
      choices.model ?? null,
      choices.effort ?? null,
    );
  }

  resetPreferences(bot: string, chatId: string, now: number) {
    // A resumed adapter session may itself retain its last model and effort.
    transaction(this.db, () => {
      this.run(
        "DELETE FROM chat_preferences WHERE bot=? AND chat_id=? AND harness=?",
        bot,
        chatId,
        this.harnessOf(bot),
      );
      this.endChat(bot, chatId, "preferences reset", now);
    });
  }

  /** Starts a chat over on every account: ends each account's active session
   * for this chat, so switching back cannot resume history from before it. */
  resetChat(bot: string, chatId: string, reason: string, now: number) {
    transaction(this.db, () => this.endChat(bot, chatId, reason, now));
  }

  private endChat(bot: string, chatId: string, reason: string, now: number) {
    this.run(
      "UPDATE sessions SET active=0, ended_at=?, end_reason=? WHERE bot=? AND chat_id=? AND active=1",
      now,
      reason,
      bot,
      chatId,
    );
    this.setKv(chatResetKey(bot, chatId), String(now));
    const sequence = this.get<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name='transcripts'",
    );
    this.setKv(chatResetTranscriptKey(bot, chatId), String(sequence?.seq ?? 0));
  }

  transcriptReset(bot: string, chatId: string) {
    const id = this.getKv(chatResetTranscriptKey(bot, chatId));
    return id === undefined
      ? { at: Number(this.getKv(chatResetKey(bot, chatId)) ?? 0), id: 0 }
      : { at: 0, id: Number(id) };
  }

  /**
   * After a harness switch: the time after which this chat's messages are new
   * to the bound account. Undefined unless another account has completed a
   * turn in this chat since the bound account last did and since the chat's
   * last /new or /model reset.
   */
  continuitySince(bot: string, chatId: string): number | undefined {
    const harness = this.harnesses.get(bot);
    if (!harness) return;
    const own = this.get<{ at: number | null }>(
      "SELECT max(last_used_at) at FROM sessions WHERE bot=? AND chat_id=? AND harness=? AND turns>0",
      bot,
      chatId,
      harness,
    )?.at;
    const ended = this.get<{ at: number | null }>(
      `SELECT max(ended_at) at FROM sessions WHERE bot=? AND chat_id=? AND end_reason IN (${CHAT_RESETS.map(() => "?").join(",")})`,
      bot,
      chatId,
      ...CHAT_RESETS,
    )?.at;
    const since = Math.max(
      own ?? 0,
      ended ?? 0,
      Number(this.getKv(chatResetKey(bot, chatId)) ?? 0) || 0,
    );
    const other = this.get(
      "SELECT 1 FROM sessions WHERE bot=? AND chat_id=? AND harness<>? AND turns>0 AND last_used_at>? LIMIT 1",
      bot,
      chatId,
      harness,
      since,
    );
    return other ? since : undefined;
  }

  activeSession(bot: string, chatId: string) {
    const scope = this.scope(bot);
    return this.get<SessionRow>(
      `SELECT id, bot, chat_id, session_id, created_at, last_used_at, turns, active, context_used, context_size, ended_at, end_reason
       FROM sessions WHERE bot=? AND chat_id=? AND active=1${scope.sql} ORDER BY id DESC LIMIT 1`,
      bot,
      chatId,
      ...scope.args,
    );
  }

  startSession(bot: string, chatId: string, sessionId: string, now: number) {
    const harness = this.harnessOf(bot);
    // Another profile keeps its active session for when the bot switches back.
    this.run(
      "UPDATE sessions SET active=0, ended_at=?, end_reason=COALESCE(end_reason, 'replaced') WHERE bot=? AND chat_id=? AND active=1 AND harness=?",
      now,
      bot,
      chatId,
      harness,
    );
    this.run(
      "INSERT INTO sessions (bot, chat_id, session_id, created_at, last_used_at, harness) VALUES (?, ?, ?, ?, ?, ?)",
      bot,
      chatId,
      sessionId,
      now,
      now,
      harness,
    );
    return this.activeSession(bot, chatId)!;
  }

  endSession(id: number, reason: string, now: number) {
    this.run(
      "UPDATE sessions SET active=0, ended_at=?, end_reason=? WHERE id=?",
      now,
      reason,
      id,
    );
  }

  countTurn(id: number, now: number, context?: { used: number; size: number }) {
    this.run(
      "UPDATE sessions SET turns=turns+1, last_used_at=?, context_used=COALESCE(?, context_used), context_size=COALESCE(?, context_size) WHERE id=?",
      now,
      context?.used ?? null,
      context?.size ?? null,
      id,
    );
  }

  saveHandoff(
    bot: string,
    chatId: string,
    sessionId: string,
    path: string,
    text: string,
    now: number,
  ) {
    this.run(
      "INSERT INTO handoffs (bot, chat_id, session_id, path, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      bot,
      chatId,
      sessionId,
      path,
      text,
      now,
    );
  }

  /** The newest eligible handoff summary written for this chat. */
  latestHandoff(bot: string, chatId: string, minCreatedAt: number) {
    return this.get<{ text: string; path: string }>(
      "SELECT text, path FROM handoffs WHERE bot=? AND chat_id=? AND created_at>=? ORDER BY id DESC LIMIT 1",
      bot,
      chatId,
      minCreatedAt,
    );
  }

  forgetHandoffs(
    bot: string,
    chatId: string,
    query: string | undefined,
    removeFile: (path: string) => void,
  ) {
    const matches = query === undefined ? () => true : transcriptMatcher(query);
    let count = 0;
    for (const row of this.all<{ id: number; path: string; text: string }>(
      "SELECT id,path,text FROM handoffs WHERE bot=? AND chat_id=?",
      bot,
      chatId,
    )) {
      if (!matches(row.text)) continue;
      removeFile(row.path);
      this.run("DELETE FROM handoffs WHERE id=?", row.id);
      count++;
    }
    return count;
  }

  recordTurn(turn: TurnRecord) {
    this.run(
      `INSERT INTO turns (bot, chat_id, session_id, kind, started_at, duration_ms, prompt_chars, reply_chars,
        input_tokens, output_tokens, total_tokens, context_used, context_size, stop_reason, error,
        usage_source, cached_read_tokens, cached_write_tokens, thought_tokens,
        harness_family, model_label, session_cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      turn.bot,
      turn.chatId,
      turn.sessionId ?? null,
      turn.kind,
      turn.startedAt,
      turn.durationMs,
      turn.promptChars,
      turn.replyChars,
      turn.inputTokens ?? null,
      turn.outputTokens ?? null,
      turn.totalTokens ?? null,
      turn.contextUsed ?? null,
      turn.contextSize ?? null,
      turn.stopReason ?? null,
      turn.error ?? null,
      turn.usageSource ?? null,
      turn.cachedReadTokens ?? null,
      turn.cachedWriteTokens ?? null,
      turn.thoughtTokens ?? null,
      turn.harnessFamily ?? null,
      turn.modelLabel ?? null,
      turn.sessionCostUsd ?? null,
    );
  }

  // Turns have no account key. If adapters reuse a native ID in this
  // chat, omit ambiguous metrics rather than crediting the wrong account.
  lastTurn(bot: string, chatId: string, sessionId: string) {
    return this.get<{
      prompt_chars: number;
      reply_chars: number;
      duration_ms: number;
      usage_source: string | null;
      input_tokens: number | null;
      output_tokens: number | null;
      total_tokens: number | null;
    }>(
      `SELECT * FROM turns WHERE bot=? AND chat_id=? AND session_id=? AND kind='turn'
       AND (SELECT count(*) FROM sessions WHERE bot=? AND chat_id=? AND session_id=?)=1
       ORDER BY id DESC LIMIT 1`,
      bot,
      chatId,
      sessionId,
      bot,
      chatId,
      sessionId,
    );
  }

  createApproval(
    bot: string,
    chatId: string,
    sessionId: string,
    title: string,
    options: unknown,
    now: number,
  ) {
    return Number(
      this.run(
        "INSERT INTO approvals (bot, chat_id, session_id, title, options, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        bot,
        chatId,
        sessionId,
        title,
        JSON.stringify(options),
        now,
      ).lastInsertRowid,
    );
  }

  resolveApproval(
    id: number,
    state: "selected" | "timeout" | "cancelled",
    choice: string | null,
    now: number,
  ) {
    this.run(
      "UPDATE approvals SET state=?, choice=?, resolved_at=? WHERE id=? AND state='pending'",
      state,
      choice,
      now,
      id,
    );
  }

  createTeamTask(input: {
    originBot: string;
    requesterBot: string;
    chatId: string;
    threadId?: number;
    channel: ChannelId;
    senders?: readonly string[];
    sessionRowId?: number;
    scope?: string;
    targetBot: string;
    task: string;
    path: readonly string[];
    parentTaskId?: number;
    now: number;
  }) {
    const id = Number(
      this.run(
        `INSERT INTO team_tasks (
          bot, requester_bot, requester_chat_id, requester_thread_id,
          requester_channel, requester_senders, requester_session, requester_scope, target_bot, task, path,
          parent_task_id, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        input.originBot,
        input.requesterBot,
        input.chatId,
        input.threadId ?? null,
        input.channel,
        input.senders?.length ? JSON.stringify(input.senders) : null,
        input.sessionRowId ?? null,
        input.scope ?? null,
        input.targetBot,
        input.task,
        JSON.stringify(input.path),
        input.parentTaskId ?? null,
        input.now,
        input.now,
      ).lastInsertRowid,
    );
    return this.getTeamTask(id)!;
  }

  getTeamTask(id: number) {
    return this.get<TeamTaskRow>("SELECT * FROM team_tasks WHERE id=?", id);
  }

  listTeamTasks(
    originBot: string,
    chatId: string,
    threadId?: number,
    state?: TeamTaskState,
  ) {
    const clauses = ["bot=?", "requester_chat_id=?"];
    const params: SQLInputValue[] = [originBot, chatId];
    if (threadId === undefined) clauses.push("requester_thread_id IS NULL");
    else {
      clauses.push("requester_thread_id=?");
      params.push(threadId);
    }
    if (state) {
      clauses.push("state=?");
      params.push(state);
    }
    return this.all<TeamTaskRow>(
      `SELECT * FROM team_tasks WHERE ${clauses.join(" AND ")} ORDER BY id ASC`,
      ...params,
    );
  }

  openChildTeamTasks(parentTaskId: number) {
    return this.all<TeamTaskRow>(
      "SELECT * FROM team_tasks WHERE parent_task_id=? AND state='open' ORDER BY id ASC",
      parentTaskId,
    );
  }

  completeTeamTask(
    id: number,
    state: "done" | "failed",
    outcome: { result?: string; error?: string },
    now: number,
  ) {
    return (
      Number(
        this.run(
          "UPDATE team_tasks SET state=?, result=?, error=?, updated_at=?, completed_at=? WHERE id=? AND state='open'",
          state,
          outcome.result ?? null,
          outcome.error ?? null,
          now,
          now,
          id,
        ).changes,
      ) > 0
    );
  }

  cancelTeamTask(id: number, now: number) {
    return (
      Number(
        this.run(
          "UPDATE team_tasks SET state='cancelled', updated_at=?, completed_at=? WHERE id=? AND state='open'",
          now,
          now,
          id,
        ).changes,
      ) > 0
    );
  }

  cancelOpenTeamTasksForChat(
    originBot: string,
    chatId: string,
    threadId: number | undefined,
    now: number,
  ) {
    return transaction(this.db, () => {
      const open = this.listTeamTasks(originBot, chatId, threadId, "open");
      for (const row of open) this.cancelTeamTask(row.id, now);
      return open;
    });
  }
}
