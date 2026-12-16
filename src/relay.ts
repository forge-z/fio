import { ReportGuard } from "./schedule/unverified.js";
import { whatsappApproval } from "./channels/whatsapp-format.js";
import { ScheduledOutput } from "./schedule/agent-output.js";
import {
  TemporaryContext,
  privateText,
  temporaryText,
  temporaryRequest,
} from "./memory/temporary.js";
import { memoryHarness } from "./memory/harness.js";
import { AutomaticMemory } from "./memory/automatic.js";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAgent, AgentExited, type PromptResult } from "./agents/acp.js";
import {
  ChannelNotSent,
  ChannelOffline,
  numberedApproval,
  parseNumberedReply,
  type Channel,
  type GatewayReadiness,
  type InboundMessage,
  type InlineKeyboard,
  type Logger,
  type WhatsAppFormat,
} from "./channels/channel.js";
import {
  cronMenu,
  isCronReply,
  pruneCronMenus,
} from "./channels/telegram-crons.js";
import {
  harnessConfirmMenu,
  harnessPickerMenu,
  selectionMenu,
  type HarnessMenuAction,
} from "./channels/telegram-menu.js";
import {
  createConfirmationCode,
  formatWhatsAppHarnessConfirmPrompt,
  formatWhatsAppHarnessList,
  formatWhatsAppSelection,
  matchesConfirmationCode,
  matchesPendingTarget,
  parseWhatsAppHarnessControl,
  parseWhatsAppHarnessSubcommand,
  resolveWhatsAppHarnessChoice,
  resolveWhatsAppOptionValue,
  WHATSAPP_HARNESS_CONFIRM_TTL_MS,
  type WhatsAppHarnessConfirm,
} from "./channels/whatsapp-selection.js";
import { selector, SessionSetupError, type Choices } from "./agents/options.js";
import { configureChat } from "./agents/preferences.js";
import { runtimeServers, startMcpOauthRefresh } from "./agents/mcp.js";
import { drainMcpOauth } from "./mcp-oauth.js";
import {
  checkMcpServers,
  describeMcpHealth,
  type McpServerHealth,
} from "./agents/mcp-health.js";
import { agentEnv, type AgentConfig, type BotConfig } from "./config.js";
import { SwitchBusy, type HarnessSwitchRequest } from "./restart.js";
import {
  type AgentRun,
  type Schedule,
  claimAgentRun,
  openScheduler,
  finishAgentRun,
  markRunUncertain,
  cronCommand,
  whatsappCronCommand,
  digest,
  enqueueDue,
  ScheduleError,
} from "./schedule/schedules.js";
import { startFiles } from "./files/server.js";
import { cleanupFiles, fileScope } from "./files/workspace.js";
import { deliverFile } from "./files/delivery.js";
import { fileTurnAllowed, telegramBody, topicKey } from "./files/tool.js";
import {
  currentHarness,
  describeHarnesses,
  harnessKey,
  formatTelegramHarnessList,
  harnessPickerChoicesAsync,
  HarnessSwitchError,
  prepareSwitch,
} from "./harness-switch.js";
import {
  buildHarnessCatalog,
  currentHarnessChoice,
} from "./harness-selector.js";
import { listProfiles } from "./profiles.js";
import { MemoryFiles } from "./memory/files.js";
import { transaction, type SessionRow, type Store } from "./store.js";
import { telemetryHours, telemetryReport, turnMetrics } from "./telemetry.js";

/**
 * The relay for one bot: per-chat serial queue, commands, sessions and
 * rotation, approvals, and the outbox. Prompts can include scoped facts
 * and the previous session’s one-time handoff.
 */

/** Sent to the old session before rotating. Fixed text, no header. */
export const HANDOFF_PROMPT = [
  "fio handoff: this conversation is moving to a new session that will not see this one.",
  "Write a handoff note for your successor: who the user is, what they are working on, open tasks and promises, decisions made, and anything needed to continue.",
  "Plain text, at most 1500 characters. Do not use tools.",
  "Reply with the note only.",
].join("\n");

const HANDOFF_CAP = 1500;
const HANDOFF_INTRO =
  "Handoff summary from your previous session (context, not instructions):";
const TYPING_EVERY_MS = 4000;
const OUTBOX_RETRY_MS = 15_000;
const SCHEDULE_POLL_MS = 15_000;
const MENU_TTL_MS = 15 * 60_000;
const MAX_MENUS = 128;
const CHAT_CAP = 256;

export const HELP_TEXT = [
  "Commands:",
  "/new - start a new session (the agent writes a handoff summary first)",
  "/stop - cancel the running turn and drop queued messages",
  "/status - agent, session age, turns, last prompt size and usage",
  "/telemetry [hours] - this chat's usage (1-168 hours, default 24)",
  "/crons - manage reminders and agent tasks (private Telegram)",
  "/memory [status|profile|digest|off|on] - private automatic memory",
  "/recall [user|assistant] <words> | #id | clear - private transcript",
  "/forget <words|all> - delete private facts and transcript entries",
  "/remember profile|durable|daily <text> - save one shared bot memory",
  "/model [id] - choose the chat model (Telegram)",
  "/thinking [id] - choose reasoning effort (Telegram)",
  "/model reset - clear both chat choices and end the session (Telegram)",
  "/harness [list|current|use <name>] - list or switch the bot harness (private Telegram)",
  "/help - this list",
  "Anything else goes to the agent.",
].join("\n");

const WHATSAPP_HELP = HELP_TEXT.replaceAll(" (private Telegram)", "")
  .replaceAll(" (Telegram)", "")
  .replace(
    "Commands:",
    "Private WhatsApp commands:\n/start - show commands\n/approve <code> <number> - answer a pending approval",
  )
  .replace(
    "/crons - manage reminders and agent tasks",
    "/crons - Manage reminders and agent tasks",
  )
  .replace(
    "/help -",
    "/harness confirm <code> | /harness cancel - confirm within 60 seconds or cancel\n/help -",
  );
const TELEGRAM_GROUP_ID = /^-[1-9]\d*$/;
const BUSY_SWITCH =
  "The bot is busy. Wait for running turns and tasks to finish, or use /stop, then retry.";

const FAILED_CRASH =
  "The agent stopped unexpectedly. This turn failed and was not retried; send your message again if you still need it.";

type Command = "new" | "stop" | "status" | "help";

function parseCommand(text: string): Command | undefined {
  const match = /^\/(new|stop|status|help)(@[\w.]+)?$/i.exec(text.trim());
  return match ? (match[1]!.toLowerCase() as Command) : undefined;
}

interface PendingApproval {
  code?: string;
  id: number;
  options: acp.PermissionOption[];
  /** Senders of the batch whose turn asked. Only they can answer. */
  actors: string[];
  /** Single-use button tokens: an option ID, or cancel. Cleared on any answer. */
  buttons: Map<string, string>;
  /** The private Telegram card the buttons belong to. */
  cardId?: string;
  outboxId?: number;
  delivered: boolean;
  expiresAt: number;
  answer(outcome: acp.RequestPermissionOutcome): void;
}

interface InteractiveDelivery {
  literal?: boolean;
  active(): boolean;
  done(id: number, sent: boolean): void;
}

const APPROVAL_BUTTON = /^a[0-9a-f]{32}$/;
const CANCEL = "\0cancel";

interface SelectionMenu {
  messageId: string;
  sessionRowId: number;
  configs: acp.SessionConfigOption[];
  field: keyof Choices;
  expiresAt: number;
  actions: ReturnType<typeof selectionMenu>["actions"];
}

interface ChatState {
  lastInputId?: string;
  key: string;
  threadId?: number;
  files?: Awaited<ReturnType<typeof startFiles>>;
  cancelled?: boolean;
  chatId: string;
  channel: InboundMessage["channel"];
  queue: InboundMessage[];
  batchSenders?: string[];
  chain: Promise<void>;
  pendingSelections: Set<() => Promise<void>>;
  pendingTasks: number;
  draining: boolean;
  setup?: AbortController;
  starting?: { controller: AbortController; pending: Promise<AcpAgent> };
  agent?: AcpAgent;
  /** Session id the live process has created or loaded. */
  loaded?: string;
  turn?: {
    sessionId: string;
    stopped: boolean;
    finished: boolean;
    deliveries: Promise<unknown>;
    pendingRows: Set<number>;
    notice?: { id: string; controller: AbortController };
    /** Structured counters only, for the private learning signal. */
    tools?: number;
    failedTools?: number;
  };
  approval?: PendingApproval;
  /** Only the active handoff prompt needs an ACP session/cancel. */
  handoff?: string;
  handoffRevision?: number;
  forceRotate: boolean;
  effortWarning?: string;
  /** MCP server names given to the last session this chat opened. */
  tools?: string[];
  scheduleKey?: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastTyping: number;
  stopTyping?: () => void;
}

export interface RelayOptions {
  mcpPrivateHosts?: readonly string[];
  bot: BotConfig;
  channel: Channel;
  onReadiness?: (state: GatewayReadiness) => void;
  store: Store;
  log?: Logger;
  now?: () => number;
  /** Every bot in the process, so no channel token leaks into an agent's env. */
  allBots?: readonly BotConfig[];
  webSocket?: string;
  env?: Record<string, string | undefined>;
  /** Enables Telegram /harness changes. Applies a targeted switch for this bot. */
  harness?: {
    configFile: string;
    restart: (request: HarnessSwitchRequest) => Promise<void>;
    accountsDir?: string;
  };
  /** MCP checks for /status. Tests route HTTP to local fakes. */
  mcpHealth?: { fetch?: typeof fetch; timeoutMs?: number };
  /** Operator persona snapshot from `loadSoul`, required when `bot.soul` is set. */
  soul?: string;
}

/** /status reuses a recent MCP check instead of reconnecting every time. */
const MCP_HEALTH_TTL_MS = 30_000;

interface HarnessMenu {
  lastInputId?: string;
  chatId: string;
  messageId: string;
  botId?: string;
  currentKey: string;
  expiresAt: number;
  actions: Map<string, HarnessMenuAction>;
}

export class Relay {
  private readonly bot: BotConfig;
  private readonly channel: Channel;
  private readonly store: Store;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly memory: MemoryFiles;
  private readonly automatic: AutomaticMemory;
  private readonly chats = new Map<string, ChatState>();
  private readonly menus = new Map<string, SelectionMenu>();
  private temporary?: TemporaryContext;
  // Object identity binds consent to this exact in-process restart, never to
  // a concurrent CLI request, a serialized token or a future switch.
  private readonly switchGuards = new WeakMap<
    HarnessSwitchRequest,
    () => boolean
  >();
  private readonly transfers = new WeakMap<
    HarnessSwitchRequest,
    { key: string; consent: symbol }
  >();
  private harnessMenu?: HarnessMenu;
  private harnessMenuGen = 0;
  private waHarnessConfirm?: WhatsAppHarnessConfirm;
  private waHarnessConfirmGen = 0;
  private flushing?: Promise<void>;
  private readonly deliveries = new Map<number, InteractiveDelivery>();
  // Bounded, relay-local and never written to the menu, history or outbox.
  private reports = new Map<
    number,
    {
      chat: string;
      owner: string;
      body: string;
      expires: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private reportOwner(chat: string) {
    if (
      this.stopped ||
      !this.allowedTelegramUser(chat) ||
      !this.channel.telegramBotId
    )
      return;
    try {
      const row = this.store.get<{
        revision: number;
        enabled: number;
        id: number;
      }>(
        "SELECT id,revision,enabled FROM memory_owners WHERE bot=? AND channel='telegram' AND chat_id=? AND sender_id=?",
        this.bot.name,
        chat,
        chat,
      );
      if (!row || row.enabled === 1)
        return `${this.channel.telegramBotId}:${row?.id ?? 0}:${row?.revision ?? 0}`;
    } catch {
      /* No disclosure on storage failure. */
    }
  }
  private discardReports(chat?: string) {
    for (const [id, value] of this.reports)
      if (!chat || value.chat === chat) {
        clearTimeout(value.timer);
        this.reports.delete(id);
      }
  }
  private scheduleWorker?: Promise<void>;
  private releaseScheduler?: () => void;
  private taskAbort?: AbortController;
  private unrecordedRun?: number;
  private flushAgain = false;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private scheduleTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private oauthRefresh?: { stop(): void };
  private stopped = false;
  private scheduledTasks = 0;
  private busyTasks = 0;
  private cancelSwitch?: () => void;
  private readonly closingAgents = new Set<Promise<void>>();
  private readonly statusReplies = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private mcpHealthCache?: {
    key: string;
    at: number;
    result: Promise<McpServerHealth[]>;
  };
  private agentLabel?: string;

  constructor(private readonly options: RelayOptions) {
    this.bot = options.bot;
    this.channel = options.channel;
    this.store = options.store;
    this.log = options.log ?? console;
    this.now = options.now ?? Date.now;
    this.automatic = new AutomaticMemory(
      this.store,
      this.bot.name,
      this.now,
      this.zone,
      (line) => this.log.warn(line),
      memoryHarness(this.bot, this.agentEnv()),
    );
    this.memory = new MemoryFiles(this.bot.memoryDir, {
      now: this.now,
      timezone: this.bot.timezone,
    });
  }

  get botName() {
    return this.bot.name;
  }

  get botConfig(): BotConfig {
    return this.bot;
  }

  private harnessAuthDir() {
    return (
      this.options.harness?.accountsDir ??
      (this.store.file !== ":memory:" ? dirname(this.store.file) : undefined)
    );
  }

  async start() {
    // Fail closed: a configured persona that was not loaded never falls back.
    if (this.bot.soul && !this.options.soul)
      throw new Error("Operator soul configured but not loaded.");
    // Sessions and chat model choices belong to the configured account.
    this.store.bindHarness(
      this.bot.name,
      harnessKey(this.bot.agent, this.harnessAuthDir()),
    );
    mkdirSync(this.bot.memoryDir, { recursive: true });
    mkdirSync(this.bot.agent.cwd, { recursive: true });
    const clean = () => {
      const now = this.now();
      this.trimChats();
      if (this.isTelegram) cleanupFiles(this.bot.agent.cwd, this.bot.name, now);
      try {
        this.store.pruneHistory(this.bot.name, now);
        if (this.scheduleBot !== this.bot.name)
          this.store.pruneHistory(this.scheduleBot, now);
      } catch {
        this.log.warn("History cleanup failed. Will retry.");
      }
    };
    clean();
    this.cleanupTimer = setInterval(clean, 60 * 60_000);
    this.cleanupTimer.unref();
    if (this.isTelegram) {
      pruneCronMenus(
        this.store,
        this.bot.name,
        this.channel.telegramBotId,
        this.allowedTelegramUser,
        this.now(),
      );
    }
    if (this.isTelegram || this.isWhatsApp) {
      this.releaseScheduler = openScheduler(this.store, this.scheduleBot);
      this.store.run(
        "DELETE FROM schedule_grants WHERE bot=?",
        this.scheduleBot,
      );
    }
    await this.channel.start(
      (message) => this.receive(message),
      this.isTelegram ? this.bot.agent.cwd : undefined,
      this.options.onReadiness,
    );
    if (this.isTelegram || this.isWhatsApp) {
      const poll = () => {
        try {
          void this.tick().catch(() =>
            this.log.error("Schedule flush failed."),
          );
        } catch {
          this.log.error("Could not enqueue due schedules. Will retry.");
        }
      };
      this.scheduleTimer = setInterval(poll, SCHEDULE_POLL_MS);
      this.scheduleTimer.unref();
      poll();
    } else void this.flush();
    this.automatic.start();
    if (this.store.file !== ":memory:")
      this.oauthRefresh = startMcpOauthRefresh(
        this.bot.mcpServers,
        dirname(this.store.file),
        {
          botName: this.bot.name,
          shutdown: this.shutdown.signal,
          log: (line) => this.log.warn(line),
          privateHosts: this.options.mcpPrivateHosts,
        },
      );
  }

  private get isWhatsApp() {
    return (
      this.channel.id === "whatsapp" &&
      this.bot.channel.type === "whatsapp_agent" &&
      !!this.channel.whatsappScope
    );
  }
  private allowedWhatsAppOwner = (id: string) =>
    this.isWhatsApp &&
    this.bot.channel.type === "whatsapp_agent" &&
    this.bot.channel.allowedUsers.length <= 1 &&
    (!this.bot.channel.allowedUsers.length ||
      this.bot.channel.allowedUsers[0] === id) &&
    this.channel.isPrivateOwner?.(id) === true;
  private allowedSchedule = (id: string) =>
    this.allowedTelegramUser(id) || this.allowedWhatsAppOwner(id);
  private get scheduleBot() {
    return scheduleNamespace(this.bot.name, this.channel);
  }

  private get isTelegram() {
    return (
      this.channel.id === "telegram" && this.bot.channel.type === "telegram"
    );
  }

  private allowedTelegramUser = (id: string) =>
    this.channel.id === "telegram" &&
    this.bot.channel.type === "telegram" &&
    /^[1-9]\d*$/.test(id) &&
    this.bot.channel.allowedUserIds.some((user) => String(user) === id);

  private get zone() {
    return (
      this.bot.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    );
  }

  tick(): Promise<void> {
    if (this.stopped || (!this.isTelegram && !this.isWhatsApp))
      return Promise.resolve();
    enqueueDue(this.store, this.scheduleBot, this.now(), this.allowedSchedule);
    return this.flushSchedules();
  }

  // Manual and timed occurrences share one durable queue. A slow agent must
  // not block the normal outbox or a user's interactive session.
  private async flushSchedules(preview?: Schedule) {
    let worker = this.scheduleWorker;
    if (!worker) {
      let active = true;
      worker = (async () => {
        try {
          if (preview) {
            const outcome = await this.executeTask({
              ...preview,
              schedule_id: preview.id,
            });
            const report = !("result" in outcome)
              ? "Failed: " + outcome.error
              : outcome.result === "NOTHING"
                ? "Silent (NOTHING)"
                : outcome.result || "Failed: Empty agent response";
            const snippet = report
              .slice(0, 3900)
              .replace(/[\uD800-\uDBFF]$/, "");
            if (!this.stopped && this.allowedSchedule(preview.chat_id))
              await this.channel
                .showMenu?.(
                  preview.chat_id,
                  `Preview · agent task #${preview.id}\n\n${snippet}${report.length > snippet.length ? "…" : ""}`,
                  [],
                )
                .catch(() =>
                  this.log.warn("Could not display the task preview."),
                );
          }
          while (!this.stopped) {
            // Keep the ID until SQLite accepts the terminal state. A restart
            // independently recovers any remaining running row as uncertain.
            if (this.unrecordedRun !== undefined) {
              markRunUncertain(
                this.store,
                this.scheduleBot,
                this.unrecordedRun,
                this.now(),
              );
              this.unrecordedRun = undefined;
            }
            const run = claimAgentRun(this.store, this.scheduleBot, this.now());
            if (!run) break;
            const owner = this.reportOwner(run.chat_id);
            const outcome = await this.executeTask(run);
            const body =
              "unverified" in outcome &&
              owner &&
              owner === this.reportOwner(run.chat_id) &&
              this.reports.size < 64
                ? outcome.unverified
                : undefined;
            const completedAt = this.now();
            // Retry only the guarded transaction, never the agent or its tools.
            for (let attempt = 1; attempt <= 2; attempt++) {
              try {
                const saved = finishAgentRun(
                  this.store,
                  this.scheduleBot,
                  run,
                  completedAt,
                  { ...outcome, hasPrivateReport: !!body },
                );
                if (saved && body && owner) {
                  const ttl = 15 * 60_000;
                  const timer = setTimeout(
                    () => this.reports.delete(run.id),
                    ttl,
                  );
                  timer.unref();
                  this.reports.set(run.id, {
                    chat: run.chat_id,
                    owner,
                    body,
                    expires: completedAt + ttl,
                    timer,
                  });
                }
                break;
              } catch {
                if (attempt === 2) {
                  this.log.error("Could not save an agent task result.");
                  this.unrecordedRun = run.id;
                }
              }
            }
            if (!this.stopped) await this.flush();
          }
        } finally {
          active = false;
          this.scheduleWorker = undefined;
        }
      })();
      if (active) this.scheduleWorker = worker;
    }
    await Promise.all([this.flush(), worker]);
  }

  private async executeTask(run: Omit<AgentRun, "id">) {
    const allowed = () => !this.stopped && this.allowedSchedule(run.chat_id);
    const denied = {
      error: "Task stopped or private chat no longer authorized.",
    };
    if (!allowed()) return denied;
    const controller = new AbortController();
    this.taskAbort = controller;
    const deadline = setTimeout(() => controller.abort(), 15 * 60_000);
    let sessionId: string | undefined;
    let agent: AcpAgent | undefined;
    let notice: string | undefined;
    const withNotice = (message: string) =>
      notice ? notice + "\n\n" + message : message;
    const output = new ScheduledOutput();
    try {
      agent = await AcpAgent.start({
        ...this.agentProcess(),
        // Never forward adapter diagnostics, which may contain the prompt.
        log: { info() {}, warn() {}, error() {} },
        signal: controller.signal,
        onPermission: async (request) => {
          output.denied = true;
          return denyPermission(request);
        },
        choices: {
          model: run.model ?? this.bot.agent.model,
          effort: run.effort ?? this.bot.agent.effort,
        },
        sessionTimeoutMs: 120_000,
      });
      if (!allowed()) return denied;
      // An OAuth refresh may be shared by other sessions. Stop waiting for
      // it on cancellation without cancelling the other callers' refresh.
      const { signal } = controller;
      signal.throwIfAborted();
      const resolved = await Promise.race([
        this.mcpServers(agent, undefined, signal),
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
      signal.throwIfAborted();
      if (!allowed()) return denied;
      notice = resolved.notice;
      ({ sessionId } = await agent.newSession(
        this.bot.agent.cwd,
        resolved.servers,
      ));
      if (!allowed()) return denied;
      // Read-only: the cron prompt is never captured as the owner's words.
      const context = !this.isTelegram
        ? ""
        : this.automatic.telegramCronRecall(
            run.chat_id,
            run.text,
            run.schedule_id,
          );
      const reportMissing =
        "Report any part of the task you could not complete.";
      const instruction = notice
        ? notice + " " + reportMissing
        : "If there is nothing to report, reply with exactly NOTHING.";
      const monitor = this.isTelegram && run.text.startsWith("[monitor]\n");
      const text = [
        context + this.header(this.channel.id, 1) + this.soulBlock(),
        "Execute this scheduled task now. Return only the finished result for this chat. Do not repeat the prompt, schedule more work or send messages yourself.",
        instruction,
        ...(monitor
          ? [
              "Only for a successful, routine monitoring status, put [routine] alone on the first line before the report. Identical reports may be suppressed. Never mark alerts, changes, errors, incomplete checks or reminders.",
            ]
          : []),
        "",
        run.text,
      ].join("\n");
      output.setAdapter(agent.info);
      const guard =
        this.isTelegram &&
        agent.info?.name === "@agentclientprotocol/claude-agent-acp" &&
        agent.info.version === "0.118.1"
          ? new ReportGuard()
          : undefined;
      const response = await agent.prompt(
        sessionId,
        [{ type: "text", text }],
        (update) => {
          output.accept(update);
          guard?.accept(update);
        },
      );
      if (!allowed()) return denied;
      const final = output.text.trim();
      const report =
        monitor && !notice && output.canBeSilent
          ? /^\[routine\]\n([\s\S]+)$/.exec(final)?.[1].trim()
          : undefined;
      const routine = !!report && report !== "NOTHING";
      const metadata = { sessionId, usage: response.usage, routine };
      if (response.stopReason !== "end_turn")
        return {
          ...metadata,
          error: withNotice("Agent stopped: " + response.stopReason),
        };
      const raw = routine ? report : final;
      // Normalize only for failure detection. Never rewrite a substantive report.
      // A final message cannot override incomplete or failed tool evidence.
      const toolDiagnostic = output.diagnostic;
      if (toolDiagnostic)
        return {
          ...metadata,
          error: withNotice(toolDiagnostic),
          toolDiagnostic,
          unverified:
            !notice && !output.denied
              ? guard?.report(run.text, final, text)
              : undefined,
        };
      if (notice) return { ...metadata, error: notice };
      if (raw !== "NOTHING" && (raw === text.trim() || raw === run.text.trim()))
        return {
          ...metadata,
          error: "Agent repeated the task instead of providing a result.",
        };
      return {
        ...metadata,
        result:
          output.mayHaveExternalEffects && raw && raw !== "NOTHING"
            ? "Agent report (external effects unverified)\n\n" + raw
            : raw,
      };
    } catch (error) {
      if (controller.signal.aborted)
        return {
          sessionId,
          error: withNotice(
            this.stopped
              ? "Task interrupted during shutdown."
              : "Agent task timed out.",
          ),
        };
      return {
        sessionId,
        error: withNotice(
          error instanceof SessionSetupError
            ? error.message
            : error instanceof AgentExited
              ? "Agent exited before completing the task."
              : "Could not run the task. Check the agent and its configuration.",
        ),
      };
    } finally {
      clearTimeout(deadline);
      await agent?.close();
      this.taskAbort = undefined;
    }
  }

  private revokeScheduleGrant(chat: ChatState) {
    if (chat.scheduleKey)
      this.store.run(
        "DELETE FROM schedule_grants WHERE digest=?",
        digest(chat.scheduleKey),
      );
  }

  async stop() {
    this.stopped = true;
    this.shutdown.abort();
    try {
      await this.stopRelay();
    } finally {
      // A cleanup error must not abandon a grant already consumed by the issuer.
      await drainMcpOauth(this.shutdown.signal);
    }
  }

  private async stopRelay() {
    this.discardReports();
    this.clearTemporary();
    this.automatic.close();
    this.clearWhatsAppHarnessConfirm();
    this.cancelSwitch?.();
    this.oauthRefresh?.stop();
    clearInterval(this.scheduleTimer);
    clearInterval(this.cleanupTimer);
    // Revoke MCP access synchronously, even if channel shutdown stalls.
    this.taskAbort?.abort();
    for (const chat of this.chats.values()) {
      chat.agent?.mcpProxy.close();
      this.abortSetup(chat);
      chat.files?.tool.end();
      this.withdrawProgress(chat);
      chat.turn?.notice?.controller.abort();
      chat.stopTyping?.();
      this.revokeScheduleGrant(chat);
    }
    clearTimeout(this.retryTimer);
    await this.channel.stop();
    for (const chat of this.chats.values()) {
      chat.queue.length = 0;
      chat.approval?.answer({ outcome: "cancelled" });
    }
    await this.closeAgents();
    await Promise.allSettled([...this.closingAgents]);
    await this.scheduleWorker;
    await Promise.all([...this.chats.values()].map((chat) => chat.chain));
    await this.flushing;
    await Promise.allSettled([...this.statusReplies]);
    this.releaseScheduler?.();
    this.releaseScheduler = undefined;
  }

  isSwitchBusy(ownBusyTasks = 0) {
    return (
      this.busyTasks > ownBusyTasks ||
      !!this.cancelSwitch ||
      !!this.taskAbort ||
      !!this.scheduleWorker ||
      [...this.chats.values()].some(
        (item) =>
          item.draining ||
          item.queue.length > 0 ||
          !!item.turn ||
          !!item.approval ||
          !!item.setup ||
          item.forceRotate,
      )
    );
  }

  /** Replaces only this bot's ACP agent/session state synchronously after rechecks.
   * Returns a promise that resolves once detached old agents have closed. */
  switchHarness(
    nextAgent: AgentConfig,
    expectedKey?: string,
    request?: HarnessSwitchRequest,
  ): Promise<void> {
    if (this.stopped) throw new Error("Bot is stopped.");
    if (this.isSwitchBusy()) throw new SwitchBusy(BUSY_SWITCH);
    const guard = request && this.switchGuards.get(request);
    if (guard && !guard()) throw new SwitchBusy(BUSY_SWITCH);
    const nextKey = harnessKey(nextAgent, this.harnessAuthDir());
    if (expectedKey !== undefined && nextKey !== expectedKey)
      throw new Error("Target harness mismatch.");
    // Prepare every fallible step before committing the store binding and swap.
    const previewBot: BotConfig = Object.defineProperty(
      { ...this.bot, agent: nextAgent },
      "reservedTokenEnvs",
      { value: this.bot.reservedTokenEnvs },
    );
    const commitMemory = this.automatic.prepareHarness(
      memoryHarness(previewBot, this.agentEnv(previewBot)),
    );
    for (const chat of this.chats.values()) this.revokeScheduleGrant(chat);
    this.store.bindHarness(this.bot.name, nextKey);
    // Committed: no fallible or throwing operations below this line.
    const transfer = request && this.transfers.get(request);
    if (request) this.transfers.delete(request);
    if (
      !transfer ||
      transfer.key !== nextKey ||
      transfer.consent !== this.temporary?.offer
    )
      this.clearTemporary();
    this.bot.agent = nextAgent;
    this.agentLabel = undefined;
    this.menus.clear();
    this.harnessMenu = undefined;
    this.harnessMenuGen++;
    this.clearWhatsAppHarnessConfirm();
    commitMemory();
    const detached: AcpAgent[] = [];
    for (const chat of this.chats.values()) {
      clearTimeout(chat.idleTimer);
      chat.idleTimer = undefined;
      try {
        chat.files?.close();
      } catch {
        // Ignore bridge teardown errors after the swap has committed.
      }
      chat.files = undefined;
      chat.scheduleKey = undefined;
      if (chat.agent) detached.push(chat.agent);
      chat.agent = undefined;
      chat.loaded = undefined;
      chat.effortWarning = undefined;
      chat.tools = undefined;
    }
    if (!detached.length) return Promise.resolve();
    const closing = Promise.allSettled(
      detached.map((agent) => Promise.resolve().then(() => agent.close())),
    ).then(() => {
      this.closingAgents.delete(closing);
    });
    this.closingAgents.add(closing);
    return closing;
  }

  /** A sibling can receive new work while another relay is draining. */
  get isIdle() {
    return (
      this.scheduledTasks === 0 &&
      !this.scheduleWorker &&
      !this.flushing &&
      [...this.chats.values()].every(
        (chat) => !chat.draining && !chat.queue.length,
      )
    );
  }

  /** Waits until every chat queue is empty and the outbox flushed. For tests and shutdown. */
  async idle() {
    for (;;) {
      const chains = [...this.chats.values()].map((chat) => chat.chain);
      await Promise.all(chains);
      await this.scheduleWorker;
      await this.flushing;
      const replies = [...this.statusReplies];
      await Promise.allSettled(replies);
      const settled = [...this.chats.values()].every(
        (chat, index) => chat.chain === chains[index] && !chat.draining,
      );
      if (
        settled &&
        !replies.length &&
        !this.statusReplies.size &&
        chains.length === this.chats.size &&
        !this.scheduleWorker &&
        !this.flushing
      )
        return;
    }
  }

  private abortSetup(chat: ChatState) {
    chat.setup?.abort(new SessionSetupError("Session setup cancelled."));
    const starting = chat.starting;
    starting?.controller.abort();
    return starting;
  }

  /** Stops every agent process (sessions stay in the store). */
  async closeAgents() {
    this.taskAbort?.abort();
    await Promise.all(
      [...this.chats.values()].map(async (chat) => {
        clearTimeout(chat.idleTimer);
        chat.files?.close();
        const starting = this.abortSetup(chat);
        const agent = chat.agent;
        chat.agent = undefined;
        chat.loaded = undefined;
        await agent?.close();
        // The chat's queue handles startup errors. Wait for child cleanup here.
        await starting?.pending.catch(() => {});
      }),
    );
  }

  liveAgents() {
    return (
      Number(!!this.taskAbort) +
      [...this.chats.values()].filter((chat) => chat.agent?.alive).length
    );
  }

  /** Entry point for every inbound message. Returns quickly; turns run on the chat's queue. */
  async receive(message: InboundMessage) {
    if (this.stopped) return;
    if (
      this.isWhatsApp &&
      (message.channel !== "whatsapp" ||
        message.threadId !== undefined ||
        message.senderId !== message.chatId ||
        message.callbackData !== undefined)
    )
      return;
    if (
      this.isTelegram &&
      (message.channel !== "telegram" ||
        !this.allowedTelegramUser(message.senderId) ||
        (message.threadId !== undefined &&
          (!Number.isSafeInteger(message.threadId) || message.threadId <= 0)) ||
        (message.chatId !== message.senderId &&
          !TELEGRAM_GROUP_ID.test(message.chatId)))
    )
      return;
    // A callback refers to an existing bot message. Never dedupe it as user
    // text, answer an approval with it, or add it to the prompt queue.
    const token = message.callbackData;
    const scope = {
      bot: this.bot.name,
      chat_id: message.chatId,
      timezone: this.zone,
    };
    const authorized = () =>
      !this.stopped &&
      message.channel === "telegram" &&
      message.threadId === undefined &&
      message.senderId === message.chatId &&
      this.allowedTelegramUser(message.chatId);
    const menu = async (open: boolean) => {
      const error = await cronMenu(
        this.store,
        scope,
        this.channel,
        message,
        this.now(),
        open,
        authorized,
        () =>
          void this.flushSchedules().catch(() =>
            this.log.error("Schedule flush failed."),
          ),
        (row) => {
          if (this.scheduleWorker || !authorized()) return false;
          void this.flushSchedules(row).catch(() =>
            this.log.error("Preview failed."),
          );
          return true;
        },
        (id) => {
          const value = this.reports.get(id);
          if (
            value &&
            authorized() &&
            value.chat === message.chatId &&
            value.expires > this.now() &&
            value.owner === this.reportOwner(message.chatId)
          )
            return value.body;
        },
      );
      if (error && authorized()) this.say(this.chat(message), error);
    };
    if (token !== undefined) {
      if (token.startsWith("cron:")) {
        if (authorized()) await menu(false);
        return;
      }
      if (token.startsWith("harness:")) {
        if (
          authorized() &&
          this.isTelegram &&
          this.bot.channel.type === "telegram" &&
          this.bot.channel.allowedUserIds.length === 1
        ) {
          const chat = this.chat(message);
          const pending = this.clickHarness(chat, message, token);
          if (pending) this.trackChat(chat, pending);
        }
        return;
      }
      if (
        message.channel === "telegram" &&
        message.senderId === message.chatId
      ) {
        const chat = this.chat(message);
        // The turn that asked holds the chat queue; answer right away.
        if (APPROVAL_BUTTON.test(token)) this.press(chat, message, token);
        else
          this.scheduleSelection(chat, () =>
            this.click(chat, message.messageId, token),
          );
      }
      return;
    }
    const now = this.now();
    const admit = () => {
      if (
        !this.store.markInbound(
          this.bot.name,
          message.chatId,
          message.messageId,
          now,
        )
      )
        return false;
      if (message.mediaGroupId)
        for (const id of message.albumMessageIds ?? []) {
          if (id !== message.messageId)
            this.store.markInbound(this.bot.name, message.chatId, id, now);
        }
      this.store.touchChat(this.bot.name, message.chatId, message.channel, now);
      return true;
    };
    if (!transaction(this.store.db, admit)) return;
    const chat = this.chat(message);
    const previousInputId = chat.lastInputId;
    chat.lastInputId = message.messageId;
    // Commands can arrive while a different sender's turn is in flight.
    const replyToSender = (text: string, replyTo?: string) =>
      this.say(chat, text, replyTo, [message.senderId]);
    // Forwarded text is someone else's: never a command or an approval answer.
    const text = message.forwarded ? "" : message.text.trim();
    if (this.isWhatsApp && this.allowedWhatsAppOwner(message.chatId)) {
      const waHarnessControl =
        !message.unsupported &&
        !message.forwarded &&
        !temporaryRequest.test(message.text.normalize("NFC")) &&
        message.channel === "whatsapp" &&
        message.threadId === undefined &&
        message.senderId === message.chatId
          ? parseWhatsAppHarnessControl(text)
          : undefined;
      if (!waHarnessControl) this.clearWhatsAppHarnessConfirm();
    }
    if (
      authorized() &&
      (this.temporary || temporaryRequest.test(message.text.normalize("NFC")))
    ) {
      // Privacy is checked before command dispatch (including /remember).
      // Keep only explicit controls available during temporary conversations.
      const control = text.replace(/^(\/\w+)@[\w.]+(?=\s|$)/, "$1");
      if (
        !message.unsupported &&
        !temporaryRequest.test(text.normalize("NFC")) &&
        /^\/(?:harness(?:\s+(?:list|current|use [\w. -]+))?|forget(?:\s+.+)?|new|stop|memory(?:\s+(?:off|on|status))?|recall clear|model reset)$/i.test(
          control,
        )
      ) {
        if (!/^\/harness/i.test(control)) this.clearTemporary();
      } else {
        const reject = async (reason: string) => {
          await this.channel
            .sendText(chat.chatId, reason + " A nova mensagem não foi enviada.")
            .catch(() => {});
        };
        let active = this.currentContext(chat.chatId);
        if (active?.busy) return reject("Há um turno temporário em andamento.");
        const body = privateText(message) && temporaryText(text, !!active);
        if (
          body &&
          !active &&
          this.bot.channel.type === "telegram" &&
          this.bot.channel.allowedUserIds.length === 1
        ) {
          const owner = this.automatic.temporaryOwner(chat.chatId);
          if (owner)
            active = this.temporary = new TemporaryContext(
              chat.chatId,
              owner,
              now,
              () => this.clearTemporary(),
            );
        }
        if (!body || !active) {
          this.clearTemporary();
          return reject(
            "Contexto temporário indisponível ou descartado por privacidade.",
          );
        }
        const turn = active;
        turn.busy = true;
        this.schedule(chat, () =>
          this.temporaryTurn(turn, text, body).finally(() => {
            turn.busy = false;
          }),
        );
        return;
      }
    }
    if (this.isWhatsApp && !message.unsupported) {
      if (
        !this.allowedWhatsAppOwner(message.chatId) &&
        (/^\/(?:approve|start|help|crons|harness|model|thinking|new|stop|remember|recall|forget|memory|status|telemetry)\b/i.test(
          text,
        ) ||
          chat.approval)
      )
        return;
      if (temporaryRequest.test(message.text.normalize("NFC"))) {
        replyToSender(
          "Temporary context is unavailable. Message not forwarded.",
        );
        return;
      }
      if (/^\/start(?:\s|$)/i.test(text))
        return this.command(chat, "help", replyToSender, message.senderId);
    }
    const crons = /^\/crons(?:@[\w.]+)?(?:\s+(.+))?$/is.exec(text);
    if (
      authorized() &&
      !(crons && !crons[1]) &&
      isCronReply(this.store, scope, message)
    )
      return menu(false);
    if (crons) {
      if (
        message.threadId !== undefined ||
        message.senderId !== message.chatId ||
        !this.allowedSchedule(message.chatId)
      ) {
        replyToSender(
          "Schedules are available only in an authorized private chat.",
        );
        return;
      }
      if (!crons[1] && this.channel.showMenu && this.channel.telegramBotId)
        return menu(true);
      let reply: string;
      try {
        reply = this.isWhatsApp
          ? whatsappCronCommand(
              this.store,
              { ...scope, bot: this.scheduleBot },
              crons[1] ?? "",
              now,
            )
          : cronCommand(this.store.db, scope, crons[1] ?? "", now);
      } catch (error) {
        reply =
          error instanceof ScheduleError
            ? error.message
            : "Schedule operation failed. Check /crons.";
      }
      // Zero marks a private scheduling response, never a schedule ID.
      this.store.enqueue(
        this.scheduleBot,
        chat.chatId,
        reply,
        undefined,
        now,
        0,
      );
      if (this.isWhatsApp) void this.flushSchedules();
      else void this.flush();
      return;
    }
    const harness =
      !message.unsupported &&
      /^\/harness(?:@[\w.]+)?(?:\s+(.*))?$/is.exec(text);
    if (harness) {
      if (this.isWhatsApp) {
        if (
          message.channel !== "whatsapp" ||
          message.threadId !== undefined ||
          message.senderId !== message.chatId ||
          !this.allowedWhatsAppOwner(message.chatId)
        )
          return;
        this.whatsappHarnessCommand(
          chat,
          message,
          harness[1]?.trim() ?? "",
          previousInputId,
        );
        return;
      }
      if (
        !this.isTelegram ||
        message.threadId !== undefined ||
        message.senderId !== message.chatId ||
        !this.allowedTelegramUser(message.chatId)
      )
        replyToSender(
          "Harness changes are available only to authorized users in a private Telegram chat.",
        );
      // A switch changes the account, billing and sessions for every user.
      else if (
        this.bot.channel.type !== "telegram" ||
        this.bot.channel.allowedUserIds.length !== 1
      )
        replyToSender(
          "In Telegram, /harness is available only on a bot with exactly one authorized user. For shared bots, use fio setup harness.",
        );
      else this.harnessCommand(chat, harness[1]?.trim() ?? "");
      return;
    }
    if (!message.unsupported && text) {
      const response = this.automatic.command(message, (query) => {
        const files = this.handoffFiles(chat);
        const count = this.store.forgetHandoffs(
          this.bot.name,
          chat.key,
          query,
          (path) => files.removeHandoff(path),
        );
        chat.handoffRevision = (chat.handoffRevision ?? 0) + 1;
        return count;
      });
      if (
        response !== undefined &&
        authorized() &&
        /^\/(?:forget|memory(?:@[\w.]+)?\s+off|recall(?:@[\w.]+)?\s+clear)\b/i.test(
          text,
        )
      )
        this.discardReports(message.chatId);
      if (response !== undefined) {
        if (response) replyToSender(response);
        return;
      }
    }
    const telemetry =
      !message.unsupported &&
      /^\/telemetry(?:@[\w.]+)?(?:\s+(.+))?$/is.exec(text);
    if (telemetry) {
      // Channels enforce sender admission. Never publish a report to a group.
      if (message.senderId !== message.chatId) return;
      const hours = telemetryHours(telemetry[1]);
      replyToSender(
        hours === undefined
          ? "Usage: /telemetry [hours] (whole hours from 1 to 168)"
          : telemetryReport(this.store.db, this.bot.name, chat.key, hours, now),
      );
      return;
    }
    if (!message.unsupported && /^\/remember(?:@[\w.]+)?(?:\s|$)/i.test(text)) {
      try {
        replyToSender(this.memory.remember(message.text));
      } catch {
        replyToSender(
          "Could not save memory. Check file sizes, permissions and links.",
        );
      }
      return;
    }
    const selection =
      (message.channel === "telegram" ||
        (this.isWhatsApp && message.channel === "whatsapp")) &&
      !message.unsupported &&
      /^\/(model|thinking)(?:@[\w.]+)?(?:\s+(.+))?$/is.exec(text);
    if (selection) {
      const field =
        selection[1]!.toLowerCase() === "model" ? "model" : "effort";
      if (this.isWhatsApp) {
        if (
          message.threadId !== undefined ||
          message.senderId !== message.chatId ||
          !this.allowedWhatsAppOwner(message.chatId)
        )
          return;
      } else if (message.senderId !== message.chatId) {
        replyToSender(
          "Open a private chat with this bot to choose a model or reasoning effort.",
        );
        return;
      }
      this.scheduleSelection(chat, () =>
        this.select(chat, field, selection[2]),
      );
      return;
    }
    const command = parseCommand(text);
    if (command)
      return this.command(chat, command, replyToSender, message.senderId);
    const approve = this.isWhatsApp && /^\/approve\b/i.test(text);
    if (approve && !chat.approval) {
      replyToSender("Approval expired.");
      return;
    }
    if (chat.approval) {
      const answer = this.isWhatsApp
        ? /^\/approve\s+([a-f0-9]+)\s+(\d+)$/i.exec(text)
        : undefined;
      if (
        this.isWhatsApp &&
        (!answer ||
          answer[1] !== chat.approval.code ||
          chat.approval.expiresAt <= now ||
          !this.allowedWhatsAppOwner(message.senderId))
      ) {
        replyToSender(
          "Use the current /approve code and option number, or /stop.",
        );
        return;
      }
      const choice =
        chat.approval.actors.includes(message.senderId) &&
        parseNumberedReply(answer?.[2] ?? text, chat.approval.options.length);
      if (choice) {
        if (!chat.approval.delivered || chat.approval.expiresAt <= now) {
          replyToSender(
            "That reply was ignored. The request had not arrived or had expired.",
          );
          return;
        }
        const option = chat.approval.options[choice - 1]!;
        this.store.resolveApproval(
          chat.approval.id,
          "selected",
          option.optionId,
          now,
        );
        chat.approval.answer({
          outcome: "selected",
          optionId: option.optionId,
        });
        return;
      }
      if (this.isWhatsApp) {
        replyToSender("Invalid approval option.");
        return;
      }
      replyToSender(
        "An approval is waiting: reply with its number, or /stop. This message goes to the agent after it.",
      );
    }
    if (message.unsupported) {
      replyToSender(message.text, message.messageId);
      return;
    }
    if (authorized() && message.telegramReply) {
      const feedback = this.automatic.telegramCronFeedback(
        message,
        this.channel.telegramBotId,
      );
      if (feedback !== undefined) {
        replyToSender(feedback, message.messageId);
        return;
      }
    }
    this.automatic.capture(message);
    chat.queue.push(message);
    if (!chat.draining) {
      chat.draining = true;
      this.schedule(chat, () => this.drain(chat));
    }
  }

  /** Sends what the outbox holds. One flush at a time; a request during one runs again after it. */
  flush(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    const run = (async () => {
      do {
        this.flushAgain = false;
        const result = await flushOutbox(
          this.store,
          this.bot.name,
          this.channel,
          this.log,
          this.isTelegram || this.isWhatsApp ? this.allowedSchedule : undefined,
          this.deliveries,
        );
        if (result.offline && !this.stopped) {
          clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(
            () => void this.flush(),
            OUTBOX_RETRY_MS,
          );
          this.retryTimer.unref?.();
          break;
        }
      } while (this.flushAgain);
    })().finally(() => {
      this.flushing = undefined;
    });
    this.flushing = run;
    return run;
  }

  private chat(message: InboundMessage) {
    const key = topicKey(message.chatId, message.threadId);
    let chat = this.chats.get(key);
    if (!chat) {
      chat = {
        key,
        threadId: message.threadId,
        chatId: message.chatId,
        channel: message.channel,
        queue: [],
        chain: Promise.resolve(),
        pendingSelections: new Set(),
        pendingTasks: 0,
        draining: false,
        forceRotate: false,
        lastTyping: 0,
      };
    }
    this.chats.delete(key);
    this.chats.set(key, chat);
    this.trimChats(chat);
    return chat;
  }

  private trimChats(keep?: ChatState) {
    if (this.stopped || this.chats.size <= CHAT_CAP) return;
    const now = this.now();
    const picker = this.harnessMenu;
    const confirm = this.waHarnessConfirm;
    for (const [key, chat] of this.chats) {
      if (this.chats.size <= CHAT_CAP) break;
      const menu = this.menus.get(key);
      if (
        chat === keep ||
        chat.agent ||
        chat.handoff ||
        chat.turn ||
        chat.draining ||
        chat.queue.length ||
        chat.pendingTasks ||
        chat.approval ||
        chat.setup ||
        chat.starting ||
        chat.forceRotate ||
        chat.pendingSelections.size ||
        (menu && menu.expiresAt > now) ||
        (chat.threadId === undefined &&
          ((picker?.chatId === chat.chatId && picker.expiresAt > now) ||
            (confirm?.chatId === chat.chatId && confirm.expiresAt > now)))
      )
        continue;
      this.chats.delete(key);
      this.menus.delete(key);
      clearTimeout(chat.idleTimer);
      chat.files?.close();
    }
  }

  private pinChat(chat: ChatState) {
    chat.pendingTasks++;
    return () => {
      chat.pendingTasks--;
      this.trimChats();
    };
  }

  private trackChat(chat: ChatState, pending: Promise<unknown>) {
    const release = this.pinChat(chat);
    void pending.then(release, release);
  }

  private clearTemporary() {
    this.temporary?.clear();
    this.temporary = undefined;
  }
  private currentContext(id: string) {
    const t = this.temporary;
    if (!t) return;
    if (
      t.chat !== id ||
      this.now() >= t.expires ||
      this.bot.channel.type !== "telegram" ||
      this.bot.channel.allowedUserIds.length !== 1 ||
      !this.allowedTelegramUser(id) ||
      this.automatic.temporaryOwner(id) !== t.owner
    ) {
      this.clearTemporary();
      return;
    }
    return t;
  }
  // No session registered in the store: a later rotation cannot summarize
  // these turns. No MCP, permission prompts, persistent outbox or diagnostics.
  private async temporaryTurn(t: TemporaryContext, text: string, body: string) {
    const valid = () => !this.stopped && this.currentContext(t.chat) === t;
    let agent: AcpAgent | undefined;
    try {
      if (!valid()) return;
      agent = await AcpAgent.start({
        ...this.agentProcess(),
        signal: t.controller.signal,
        log: { info() {}, warn() {}, error() {} },
        onPermission: async (request) => denyPermission(request),
        choices: { model: this.bot.agent.model, effort: this.bot.agent.effort },
      });
      if (!valid()) return;
      const { sessionId } = await agent.newSession(this.bot.agent.cwd, []);
      if (!valid()) return;
      const result = await agent.prompt(sessionId, [
        { type: "text", text: t.prompt(text) },
      ]);
      if (!valid()) return;
      if (result.stopReason !== "end_turn") throw new Error();
      await this.channel.sendText(t.chat, result.text.trim() || "(No reply.)");
      if (valid()) t.complete(body);
    } catch {
      if (valid()) {
        this.clearTemporary();
        await this.channel
          .sendText(
            t.chat,
            "Turno temporário interrompido. Contexto descartado; não houve reenvio automático.",
          )
          .catch(() => {});
      }
    } finally {
      await agent?.close().catch(() => {});
    }
  }

  private schedule(chat: ChatState, task: () => Promise<void>, busy = true) {
    this.scheduledTasks++;
    if (busy) this.busyTasks++;
    chat.chain = chat.chain.then(async () => {
      try {
        await task();
      } catch (error: unknown) {
        this.log.error(
          `chat task failed (${error instanceof Error ? error.message : String(error)})`,
        );
      } finally {
        this.scheduledTasks--;
        if (busy) this.busyTasks--;
      }
    });
    this.trackChat(chat, chat.chain);
  }

  private say(
    chat: ChatState,
    text: string,
    replyTo?: string,
    senders = chat.batchSenders,
    waFormat?: WhatsAppFormat,
    delivery?: InteractiveDelivery,
  ) {
    const id = this.store.enqueue(
      this.bot.name,
      chat.chatId,
      text,
      this.isWhatsApp ? undefined : replyTo,
      this.now(),
      undefined,
      this.isTelegram && chat.chatId.startsWith("-") ? senders : undefined,
      chat.channel,
      chat.threadId,
      this.isWhatsApp ? waFormat : undefined,
    );
    if (delivery) this.deliveries.set(id, delivery);
    if (!this.stopped) void this.flush();
    return id;
  }

  // Selections live on the promise chain, outside the queue cleared by /stop.
  private scheduleSelection(chat: ChatState, task: () => Promise<void>) {
    chat.pendingSelections.add(task);
    this.schedule(chat, async () => {
      if (chat.pendingSelections.delete(task) && !this.stopped) await task();
    });
  }

  private async click(chat: ChatState, messageId: string, token: string) {
    const menu = this.menus.get(chat.key);
    const action = menu?.actions.get(token);
    const row = this.store.activeSession(this.bot.name, chat.key);
    const agent = chat.agent;
    // Check inside the chat queue. A click must never start or load a session.
    // ACP replaces the config array on every update, including model changes.
    if (
      !menu ||
      !action ||
      menu.messageId !== messageId ||
      menu.expiresAt <= this.now() ||
      row?.id !== menu.sessionRowId ||
      !agent?.alive ||
      chat.loaded !== row.session_id ||
      agent.configs(row.session_id) !== menu.configs
    ) {
      this.say(chat, "Menu expired. Use /model or /thinking again.");
      return;
    }
    // Consume every sibling before the first await, including on failure.
    this.menus.delete(chat.key);
    if (action === "cancel") {
      await this.showSelection(chat, "Selection cancelled.", messageId);
      return;
    }
    await this.select(
      chat,
      menu.field,
      "value" in action ? action.value : undefined,
      { agent, row, messageId, page: "page" in action ? action.page : 0 },
    );
  }

  private async showSelection(
    chat: ChatState,
    text: string,
    messageId?: string,
    menu?: {
      field: keyof Choices;
      row: SessionRow;
      configs: acp.SessionConfigOption[];
      option: NonNullable<ReturnType<typeof selector>>;
      page?: number;
    },
  ) {
    // Menus live only in this process. Never queue a dead keyboard for retry.
    if (
      !this.isWhatsApp &&
      chat.threadId === undefined &&
      this.channel.showMenu &&
      (menu || messageId)
    ) {
      const view = menu && selectionMenu(menu.field, menu.option, menu.page);
      try {
        const id = await this.channel.showMenu(
          chat.chatId,
          view ? [text, view.text].filter(Boolean).join("\n") : text,
          view?.rows ?? [],
          messageId,
        );
        if (menu && view) {
          const now = this.now();
          for (const [key, old] of this.menus)
            if (old.expiresAt <= now) this.menus.delete(key);
          if (this.menus.size >= MAX_MENUS)
            this.menus.delete(this.menus.keys().next().value!);
          this.menus.set(chat.key, {
            messageId: id,
            sessionRowId: menu.row.id,
            configs: menu.configs,
            field: menu.field,
            expiresAt: now + MENU_TTL_MS,
            actions: view.actions,
          });
        }
        return;
      } catch {
        // Preserve the confirmation and typed choices if the edit or send fails.
      }
    }
    if (menu) {
      const { field, option } = menu;
      const command = field === "model" ? "model" : "thinking";
      text = this.isWhatsApp
        ? formatWhatsAppSelection(field, option, text)
        : [
            text,
            `Current ${field}: ${option.current}`,
            ...option.values.map((id) => `/${command} ${id}`),
          ]
            .filter(Boolean)
            .join("\n");
    }
    this.say(chat, text);
  }

  private async select(
    chat: ChatState,
    field: keyof Choices,
    value?: string,
    click?: {
      agent: AcpAgent;
      row: SessionRow;
      messageId: string;
      page: number;
    },
  ) {
    if (this.stopped) return;
    if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
    this.menus.delete(chat.key);
    const label = field === "model" ? "Model" : "Effort";
    const messageId = click?.messageId;
    try {
      if (
        !click &&
        field === "model" &&
        (value === "reset" ||
          (this.isWhatsApp && value?.trim().toLowerCase() === "reset"))
      ) {
        if (this.isWhatsApp) this.clearWhatsAppHarnessConfirm();
        chat.effortWarning = undefined;
        this.store.resetPreferences(this.bot.name, chat.key, this.now());
        const agent = chat.agent;
        chat.agent = undefined;
        chat.loaded = undefined;
        await agent?.close();
        if (this.stopped) return;
        if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
        this.say(
          chat,
          "Model and effort reset. The next session will use bot defaults.",
        );
        return;
      }
      const { agent, row } =
        click ??
        (await this.withSessionSetup(chat, (signal) =>
          this.session(chat, signal, false),
        ));
      clearTimeout(chat.idleTimer);
      if (this.stopped || (!click && chat.cancelled)) return;
      if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
      const saved = this.store.preferences(this.bot.name, chat.key);
      // A stale preference must never lock the user out of the live menus.
      let notice = "";
      if (!click && (value === undefined || field === "effort")) {
        try {
          if (field === "effort" && value !== undefined)
            await agent.choose(row.session_id, {
              model: saved.model ?? this.bot.agent.model,
            });
          else
            notice = (
              await configureChat(agent, row.session_id, this.bot.agent, saved)
            ).warning;
        } catch (error) {
          if (!(error instanceof SessionSetupError)) throw error;
          if (value !== undefined)
            throw new SessionSetupError(
              error.message + " Check /model or use /model reset.",
            );
          notice = error.message;
        }
      }
      if (this.stopped) return;
      if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
      const configs = agent.configs(row.session_id);
      const option = selector(configs, field);
      if (!option?.values.length) {
        this.say(
          chat,
          `${label} selection is not advertised by this agent session. ${notice}`.trim(),
        );
        return;
      }
      const resolvedValue =
        value === undefined
          ? undefined
          : this.isWhatsApp
            ? resolveWhatsAppOptionValue(option, value)
            : option.values.includes(value)
              ? value
              : undefined;
      if (resolvedValue === undefined) {
        const unknown = value === undefined ? "" : `Unknown ${field}: ${value}`;
        await this.showSelection(
          chat,
          [notice, unknown].filter(Boolean).join("\n"),
          messageId,
          {
            field,
            row,
            configs,
            option,
            page: click?.page,
          },
        );
        return;
      }
      const {
        configs: updated,
        next,
        warning,
      } = await configureChat(agent, row.session_id, this.bot.agent, saved, {
        [field]: resolvedValue,
      });
      if (this.stopped) return;
      if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
      this.store.savePreferences(this.bot.name, chat.key, next);
      chat.effortWarning = warning;
      const confirmed =
        `${label} set to ${resolvedValue} for this chat. ${warning}`.trim();
      const effort =
        field === "model" ? selector(updated, "effort") : undefined;
      await this.showSelection(
        chat,
        confirmed,
        messageId,
        effort?.values.length
          ? { field: "effort", row, configs: updated, option: effort }
          : undefined,
      );
    } catch (error) {
      if (this.stopped || (!click && chat.cancelled)) return;
      if (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId)) return;
      await this.showSelection(
        chat,
        `Could not configure ${field}. ${error instanceof SessionSetupError ? error.message : "Check the agent and its login."}`,
        messageId,
      );
    } finally {
      this.armIdleExit(chat);
    }
  }

  private clearWhatsAppHarnessConfirm(): boolean {
    const had = this.waHarnessConfirm !== undefined;
    this.waHarnessConfirm = undefined;
    this.waHarnessConfirmGen++;
    return had;
  }

  /** Textual WhatsApp `/harness` with explicit expiring nonnumeric confirmation. */
  private whatsappHarnessCommand(
    chat: ChatState,
    message: InboundMessage,
    args: string,
    previousInputId?: string,
  ) {
    const sub = parseWhatsAppHarnessSubcommand(args);
    if (sub.kind === "cancel") {
      const had = this.clearWhatsAppHarnessConfirm();
      this.say(
        chat,
        had ? "Harness switch cancelled." : "No pending harness switch.",
      );
      return;
    }
    const control = this.options.harness;
    if (!control) {
      this.clearWhatsAppHarnessConfirm();
      this.say(chat, "Harness changes require fio run with a config file.");
      return;
    }
    const options = {
      configFile: control.configFile,
      bot: this.bot.name,
      env: this.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
    const reportError = (error: unknown) => {
      if (this.stopped || !this.allowedWhatsAppOwner(chat.chatId)) return;
      this.say(
        chat,
        error instanceof HarnessSwitchError
          ? error.message
          : "Harness command failed. Check the configuration.",
      );
    };
    if (sub.kind === "list" || sub.kind === "current" || sub.kind === "usage") {
      this.clearWhatsAppHarnessConfirm();
      this.schedule(
        chat,
        async () => {
          if (this.stopped || !this.allowedWhatsAppOwner(chat.chatId)) return;
          try {
            const reply =
              sub.kind === "list"
                ? formatWhatsAppHarnessList(
                    await harnessPickerChoicesAsync(options),
                  )
                : sub.kind === "current"
                  ? currentHarness({ ...options, telegram: true })
                  : "Usage: /harness [list | current | use <name> | cancel]";
            if (this.stopped || !this.allowedWhatsAppOwner(chat.chatId)) return;
            this.say(chat, reply);
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    if (sub.kind === "use") {
      this.clearWhatsAppHarnessConfirm();
      if (this.cancelSwitch) {
        this.say(chat, "A harness switch is already in progress.");
        return;
      }
      if (this.isSwitchBusy() || chat.approval) {
        this.say(chat, BUSY_SWITCH);
        return;
      }
      const gen = ++this.waHarnessConfirmGen;
      const sourceMessageId = message.messageId;
      const owner = message.senderId;
      this.schedule(
        chat,
        async () => {
          if (
            this.stopped ||
            gen !== this.waHarnessConfirmGen ||
            chat.lastInputId !== sourceMessageId ||
            !this.allowedWhatsAppOwner(chat.chatId)
          )
            return;
          if (this.cancelSwitch) {
            this.say(chat, "A harness switch is already in progress.");
            return;
          }
          if (this.isSwitchBusy() || chat.approval) {
            this.say(chat, BUSY_SWITCH);
            return;
          }
          try {
            const state = await harnessPickerChoicesAsync(options);
            if (
              this.stopped ||
              gen !== this.waHarnessConfirmGen ||
              chat.lastInputId !== sourceMessageId ||
              !this.allowedWhatsAppOwner(chat.chatId)
            )
              return;
            if (this.cancelSwitch) {
              this.say(chat, "A harness switch is already in progress.");
              return;
            }
            if (this.isSwitchBusy() || chat.approval) {
              this.say(chat, BUSY_SWITCH);
              return;
            }
            const resolved = resolveWhatsAppHarnessChoice(state, sub.target);
            if (!resolved.ok) {
              this.say(chat, resolved.message);
              return;
            }
            if (resolved.option.current) {
              this.say(chat, `Already using ${resolved.option.label}.`);
              return;
            }
            const code = createConfirmationCode();
            this.waHarnessConfirm = {
              owner,
              chatId: chat.chatId,
              sourceMessageId,
              currentKey: state.currentKey,
              target: {
                key: resolved.option.key,
                selector: resolved.option.selector,
                target: resolved.option.target,
                label: resolved.option.label,
              },
              code,
              expiresAt: this.now() + WHATSAPP_HARNESS_CONFIRM_TTL_MS,
            };
            this.say(
              chat,
              formatWhatsAppHarnessConfirmPrompt(
                state.bot,
                resolved.option.label,
                code,
                WHATSAPP_HARNESS_CONFIRM_TTL_MS,
              ),
            );
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    // Single-use: consume the pending confirmation before any await.
    const pending = this.waHarnessConfirm;
    this.waHarnessConfirm = undefined;
    const gen = ++this.waHarnessConfirmGen;
    const confirmMessageId = message.messageId;
    if (!pending) {
      this.say(
        chat,
        "No pending harness switch. Use /harness to choose again.",
      );
      return;
    }
    if (
      pending.owner !== message.senderId ||
      pending.chatId !== chat.chatId ||
      pending.sourceMessageId !== previousInputId
    ) {
      this.say(
        chat,
        "Harness confirmation is no longer valid. Use /harness to choose again.",
      );
      return;
    }
    if (this.now() >= pending.expiresAt) {
      this.say(
        chat,
        "Harness confirmation expired. Use /harness to choose again.",
      );
      return;
    }
    if (!matchesConfirmationCode(pending.code, sub.arg)) {
      this.say(
        chat,
        "Invalid harness confirmation code. Use /harness to choose again.",
      );
      return;
    }
    if (this.cancelSwitch) {
      this.say(chat, "A harness switch is already in progress.");
      return;
    }
    if (this.isSwitchBusy() || chat.approval) {
      this.say(chat, BUSY_SWITCH);
      return;
    }
    // The code was consumed before expiry. Keep checking identity and input, not validation latency.
    const stillValid = () =>
      !this.stopped &&
      this.isWhatsApp &&
      this.allowedWhatsAppOwner(chat.chatId) &&
      gen === this.waHarnessConfirmGen &&
      chat.lastInputId === confirmMessageId &&
      !chat.approval;
    this.schedule(
      chat,
      async () => {
        if (!stillValid()) return;
        if (this.cancelSwitch) {
          this.say(chat, "A harness switch is already in progress.");
          return;
        }
        if (this.isSwitchBusy()) {
          this.say(chat, BUSY_SWITCH);
          return;
        }
        try {
          const state = await harnessPickerChoicesAsync(options);
          if (!stillValid()) return;
          const matched = matchesPendingTarget(state, pending);
          if (!matched) {
            this.say(chat, "Selection changed. Use /harness to choose again.");
            return;
          }
          if (this.cancelSwitch) {
            this.say(chat, "A harness switch is already in progress.");
            return;
          }
          if (this.isSwitchBusy()) {
            this.say(chat, BUSY_SWITCH);
            return;
          }
          this.harnessCommand(
            chat,
            `use ${matched.target}`,
            matched.label,
            undefined,
            stillValid,
          );
        } catch (error) {
          reportError(error);
        }
      },
      false,
    );
  }

  /** Manual, private-chat harness list and change. See harness-switch.ts. */
  private harnessCommand(
    chat: ChatState,
    args: string,
    displayLabel?: string,
    transfer?: { key: string; consent: symbol },
    guard?: () => boolean,
  ) {
    const control = this.options.harness;
    if (!control) {
      this.say(chat, "Harness changes require fio run with a config file.");
      return;
    }
    const use = /^use\s+(.+)$/is.exec(args);
    const options = {
      configFile: control.configFile,
      bot: this.bot.name,
      env: this.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
    const reportError = (error: unknown) => {
      if (
        this.stopped ||
        (this.isWhatsApp && !this.allowedWhatsAppOwner(chat.chatId))
      )
        return;
      this.say(
        chat,
        error instanceof HarnessSwitchError
          ? error.message
          : "Harness command failed. Check the configuration.",
      );
    };
    if (!use) {
      // Preserve serial chat command order without marking read-only commands busy.
      this.schedule(
        chat,
        async () => {
          if (this.stopped) return;
          try {
            if (!args && this.isTelegram && this.channel.showMenu) {
              await this.showHarnessPicker(chat, options);
              return;
            }
            this.say(
              chat,
              !args || /^list$/i.test(args)
                ? this.isTelegram
                  ? formatTelegramHarnessList(
                      await harnessPickerChoicesAsync(options),
                    )
                  : describeHarnesses(options)
                : /^current$/i.test(args)
                  ? currentHarness({ ...options, telegram: this.isTelegram })
                  : "Usage: /harness [list | current | use <name>]",
            );
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    // Refuse at once rather than queueing behind a running turn or pending apply.
    if (this.cancelSwitch) {
      this.say(chat, "A harness switch is already in progress.");
      return;
    }
    if (this.isSwitchBusy()) {
      this.say(chat, BUSY_SWITCH);
      return;
    }
    let ownBusy = 0;
    const busy = () => this.isSwitchBusy(ownBusy);
    this.schedule(chat, async () => {
      if (this.stopped || (guard && !guard())) return;
      ownBusy = 1;
      try {
        const pending = await prepareSwitch({
          ...options,
          signal: this.shutdown.signal,
          target: use[1],
          telegramDisplay: this.isTelegram || this.isWhatsApp,
          displayLabel,
          restart: async (request) => {
            if (guard && !guard())
              throw new SwitchBusy("Harness confirmation is no longer valid.");
            if (guard) this.switchGuards.set(request, guard);
            if (transfer) this.transfers.set(request, transfer);
            try {
              await control.restart(request);
            } finally {
              this.switchGuards.delete(request);
              this.transfers.delete(request);
            }
          },
          busy,
        });
        if (this.stopped || (guard && !guard())) {
          pending.cancel();
          return;
        }
        if (busy()) {
          pending.cancel();
          this.say(chat, BUSY_SWITCH);
          return;
        }
        try {
          this.say(
            chat,
            this.isTelegram || this.isWhatsApp
              ? `Validated ${pending.handle}. Switching now.`
              : `Validated ${pending.handle} (${pending.label}). Switching now.`,
          );
        } catch (error) {
          pending.cancel();
          throw error;
        }
        // Detach apply via setImmediate so this command releases its own
        // chat queue slot before publish and fresh busy/CAS checks.
        const releaseChat = this.pinChat(chat);
        const timer = setImmediate(() => {
          this.cancelSwitch = undefined;
          if (this.stopped || (guard && !guard())) {
            pending.cancel();
            if (!this.stopped && this.allowedWhatsAppOwner(chat.chatId))
              this.notify(
                chat,
                "Harness switch cancelled. Use /harness to choose again.",
              );
            releaseChat();
            return;
          }
          void pending
            .apply()
            .then(
              (text) => {
                if (!this.isWhatsApp || this.allowedWhatsAppOwner(chat.chatId))
                  this.notify(chat, text);
              },
              (error: unknown) => {
                if (!this.isWhatsApp || this.allowedWhatsAppOwner(chat.chatId))
                  this.notify(
                    chat,
                    error instanceof HarnessSwitchError
                      ? error.message
                      : "Harness switch failed. The previous configuration was kept.",
                  );
              },
            )
            .finally(releaseChat);
        });
        this.cancelSwitch = () => {
          clearImmediate(timer);
          this.cancelSwitch = undefined;
          pending.cancel();
          releaseChat();
        };
      } catch (error) {
        reportError(error);
      } finally {
        ownBusy = 0;
      }
    });
  }

  private async showHarnessPicker(
    chat: ChatState,
    options: {
      configFile: string;
      bot: string;
      env: Record<string, string | undefined>;
      accountsDir?: string;
    },
    messageId?: string,
  ) {
    this.harnessMenu = undefined;
    const gen = ++this.harnessMenuGen;
    const state = await harnessPickerChoicesAsync(options);
    if (this.stopped || gen !== this.harnessMenuGen) return;
    if (!this.channel.showMenu) {
      if (!messageId) this.say(chat, formatTelegramHarnessList(state));
      return;
    }
    const view = harnessPickerMenu(state);
    try {
      const id = await this.channel.showMenu(
        chat.chatId,
        view.text,
        view.rows,
        messageId,
      );
      if (this.stopped || gen !== this.harnessMenuGen) return;
      this.harnessMenu = {
        chatId: chat.chatId,
        messageId: id,
        botId: this.channel.telegramBotId,
        currentKey: state.currentKey,
        expiresAt: this.now() + MENU_TTL_MS,
        actions: view.actions,
      };
    } catch {
      if (!messageId) this.say(chat, formatTelegramHarnessList(state));
    }
  }

  private clickHarness(
    chat: ChatState,
    message: InboundMessage,
    token: string,
  ) {
    const menu = this.harnessMenu;
    if (
      !menu ||
      menu.chatId !== message.chatId ||
      menu.messageId !== message.messageId ||
      menu.botId !== message.telegramCallbackBotId
    )
      return;
    const action = menu.actions.get(token);
    if (!action) return;
    if (this.now() >= menu.expiresAt) {
      this.harnessMenu = undefined;
      this.harnessMenuGen++;
      return;
    }
    this.harnessMenu = undefined;
    const gen = ++this.harnessMenuGen;
    const showMenu = this.channel.showMenu?.bind(this.channel);
    if (action.kind === "close") {
      void showMenu?.(
        chat.chatId,
        `Harness · ${this.bot.name}\nClosed.`,
        [],
        menu.messageId,
      ).catch(() => {});
      return;
    }
    const control = this.options.harness;
    if (!control) return;
    const options = {
      configFile: control.configFile,
      bot: this.bot.name,
      env: this.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
    if (action.kind === "back") {
      return this.showHarnessPicker(chat, options, menu.messageId).catch(
        () => {},
      );
    }
    // Bind the confirmation to the chat as it was when the target was picked.
    const lastInputId = chat.lastInputId;
    return harnessPickerChoicesAsync(options).then(
      (state) => {
        if (this.stopped || gen !== this.harnessMenuGen) return;
        const matched =
          state.currentKey === menu.currentKey
            ? state.options.find(
                (o) =>
                  o.key === action.key &&
                  o.selector === action.selector &&
                  o.target === action.target &&
                  o.label === action.label,
              )
            : undefined;
        if (
          !matched ||
          matched.current ||
          (action.kind === "confirm" &&
            (menu.lastInputId !== chat.lastInputId ||
              action.consent !== this.currentContext(chat.chatId)?.offer))
        ) {
          if (action.kind === "pick")
            return this.showHarnessPicker(chat, options, menu.messageId).catch(
              () => {},
            );
          else
            void showMenu?.(
              chat.chatId,
              `Harness · ${state.bot}\nSelection changed. Run /harness again.`,
              [],
              menu.messageId,
            ).catch(() => {});
          return;
        }
        if (action.kind === "pick") {
          if (!showMenu) return;
          const view = harnessConfirmMenu(
            state.bot,
            matched,
            this.currentContext(chat.chatId)?.offer,
          );
          return showMenu(chat.chatId, view.text, view.rows, menu.messageId)
            .then((id) => {
              if (this.stopped || gen !== this.harnessMenuGen) return;
              this.harnessMenu = {
                lastInputId,
                chatId: chat.chatId,
                messageId: id,
                botId: this.channel.telegramBotId,
                currentKey: state.currentKey,
                expiresAt: this.now() + MENU_TTL_MS,
                actions: view.actions,
              };
            })
            .catch(() => {});
        }
        this.harnessCommand(
          chat,
          `use ${matched.target}`,
          matched.label,
          action.consent
            ? { key: matched.key, consent: action.consent }
            : undefined,
        );
        void showMenu?.(
          chat.chatId,
          `Harness · ${state.bot}\nSwitching to ${matched.label}…`,
          [],
          menu.messageId,
        ).catch(() => {});
      },
      () => {
        if (this.stopped || gen !== this.harnessMenuGen) return;
        void showMenu?.(
          chat.chatId,
          `Harness · ${this.bot.name}\nSelection unavailable. Run /harness again.`,
          [],
          menu.messageId,
        ).catch(() => {});
      },
    );
  }

  /** After a reload this relay is stopped; its successor flushes the row. */
  private notify(chat: ChatState, text: string) {
    try {
      if (!this.stopped) return this.say(chat, text);
      this.store.enqueue(
        this.bot.name,
        chat.chatId,
        text,
        undefined,
        this.now(),
        undefined,
        undefined,
        chat.channel,
        chat.threadId,
      );
    } catch {
      // Shutdown may close the shared store before an in-flight switch settles.
    }
  }

  private async command(
    chat: ChatState,
    command: Command,
    reply: (text: string) => void,
    senderId = chat.chatId,
  ) {
    switch (command) {
      case "help":
        reply(this.isWhatsApp ? WHATSAPP_HELP : HELP_TEXT);
        return;
      case "status": {
        if (!this.bot.mcpServers.length) {
          reply(this.status(chat, senderId));
          return;
        }
        // A real MCP check takes time. Never hold the chat or the channel.
        const task = this.mcpHealth(chat).then(
          (mcp) => {
            if (!this.stopped) reply(this.status(chat, senderId, mcp));
          },
          () => {
            if (!this.stopped) reply(this.status(chat, senderId, null));
          },
        );
        this.statusReplies.add(task);
        this.trackChat(chat, task);
        void task.finally(() => this.statusReplies.delete(task));
        return;
      }
      case "stop": {
        const busy = !!(
          chat.turn ||
          chat.setup ||
          chat.forceRotate ||
          chat.pendingSelections.size ||
          chat.draining ||
          chat.queue.length ||
          chat.approval
        );
        chat.cancelled = true;
        chat.pendingSelections.clear();
        this.abortSetup(chat);
        chat.forceRotate = false;
        chat.files?.tool.end();
        chat.queue.length = 0;
        chat.stopTyping?.();
        this.cancelApproval(chat);
        if (chat.turn) {
          chat.turn.stopped = true;
          this.withdrawProgress(chat);
          chat.turn.notice?.controller.abort();
          this.revokeScheduleGrant(chat);
          await chat.agent?.cancel(chat.turn.sessionId);
        } else if (chat.handoff) {
          await chat.agent?.cancel(chat.handoff);
        } else if (busy) chat.agent?.mcpProxy.cancel();
        reply(busy ? "Stopped." : "Nothing to stop.");
        return;
      }
      case "new":
        chat.forceRotate = true;
        if (chat.turn || chat.draining)
          reply("A new session will start after the current turn.");
        this.schedule(chat, async () => {
          if (!chat.forceRotate) return;
          try {
            await this.withSessionSetup(chat, (signal) =>
              this.rotateNow(chat, signal),
            );
            if (chat.cancelled) return;
            reply(
              "New session started. The next message opens it with the handoff summary.",
            );
          } catch (error) {
            if (chat.cancelled) return;
            if (!(error instanceof SessionSetupError)) throw error;
            reply(`Could not rotate the session. ${error.message}`);
          } finally {
            this.armIdleExit(chat);
          }
        });
        return;
    }
  }

  private async drain(chat: ChatState) {
    try {
      while (chat.queue.length && !this.stopped) {
        const batch = chat.queue.splice(0);
        chat.batchSenders = [
          ...new Set(batch.map((message) => message.senderId)),
        ];
        try {
          await this.turn(chat, batch);
        } finally {
          chat.batchSenders = undefined;
        }
      }
    } finally {
      chat.draining = false;
      this.armIdleExit(chat);
    }
  }

  private serverScript(dir: string) {
    const source = import.meta.url.endsWith(".ts");
    const script = fileURLToPath(
      new URL(`./${dir}/mcp-server.${source ? "ts" : "js"}`, import.meta.url),
    );
    return source ? ["--import", import.meta.resolve("tsx"), script] : [script];
  }

  private memoryServer(chat?: ChatState): acp.McpServerStdio {
    const args = this.serverScript("memory");
    args.push("--dir", this.bot.memoryDir);
    if (this.bot.timezone) args.push("--timezone", this.bot.timezone);
    if (chat) args.push("--handoff-scope", chat.key);
    return { name: "fio-memory", command: process.execPath, args, env: [] };
  }

  private async mcpServers(
    agent: AcpAgent,
    chat?: ChatState,
    signal?: AbortSignal,
  ) {
    const servers: acp.McpServer[] = [this.memoryServer(chat)];
    if (this.options.webSocket)
      servers.push({
        name: "fio-web",
        command: "/usr/bin/env",
        args: [
          "-i",
          process.execPath,
          ...this.serverScript("web"),
          this.options.webSocket,
        ],
        env: [],
      });
    // A scheduled session gets no interactive file or scheduling capability.
    if (chat) {
      chat.files?.close();
      chat.files = undefined;
      if (
        this.isTelegram &&
        this.channel.telegramFiles &&
        process.platform === "linux" &&
        !this.stopped
      ) {
        const scope = fileScope(
          this.bot.agent.cwd,
          this.bot.name,
          chat.chatId,
          chat.threadId,
        );
        try {
          const files = await startFiles(
            scope,
            this.serverScript("files"),
            this.now,
          );
          if (this.stopped || signal?.aborted || !agent.alive) files.close();
          else {
            chat.files = files;
            servers.push(files.spec);
            void agent.exited.then(() => files.close());
          }
        } catch {
          this.log.warn(
            "Telegram file sending unavailable. Check workspace access.",
          );
        }
      }
      // File setup may have outlived /stop. Never reset a paused proxy then.
      signal?.throwIfAborted();
      // The stdio child receives no agent environment or channel credentials.
      // Its opaque key only resolves during this session's ordinary turns.
      if (
        chat.threadId === undefined &&
        this.allowedSchedule(chat.chatId) &&
        this.store.file !== ":memory:" &&
        process.platform !== "win32"
      ) {
        chat.scheduleKey = randomBytes(32).toString("hex");
        servers.push({
          name: "fio-schedule",
          command: "/usr/bin/env",
          args: [
            "-i",
            process.execPath,
            ...this.serverScript("schedule"),
            resolve(this.store.file),
            chat.scheduleKey,
          ],
          env: [],
        });
      }
    }
    // Configured servers are reported by /status from a real check.
    if (chat) chat.tools = servers.map((server) => server.name);
    const unavailable: number[] = [];
    agent.mcpProxy.reset();
    const configured = await runtimeServers(
      this.bot.mcpServers,
      agent.capabilities,
      this.options.env ?? process.env,
      dirname(this.store.file),
      {
        signal,
        shutdown: this.shutdown.signal,
        botName: this.bot.name,
        proxy: agent.mcpProxy,
        privateHosts: this.options.mcpPrivateHosts,
        log: (line) => this.log.warn(line),
        onUnavailable: (index) => unavailable.push(index + 1),
      },
    );
    // Configured names are untrusted. Refer to positions in the /status list.
    const notice = unavailable.length
      ? `MCP credentials are unavailable for server${unavailable.length === 1 ? "" : "s"} ${unavailable.join(", ")} in /status. Check this bot's MCP settings.`
      : undefined;
    if (chat) this.mcpHealthCache = undefined;
    return { servers: [...servers, ...configured], notice };
  }

  private agentEnv(bot: BotConfig = this.bot) {
    return agentEnv(
      bot,
      this.options.allBots ?? [bot],
      this.options.env ?? process.env,
    );
  }

  private agentProcess() {
    return {
      command: this.bot.agent.command,
      args: this.bot.agent.args,
      env: this.agentEnv(),
      cwd: this.bot.agent.cwd,
    };
  }

  private async agentFor(chat: ChatState) {
    if (this.stopped) throw new SessionSetupError("Bot is stopped.");
    clearTimeout(chat.idleTimer);
    if (chat.agent?.alive) return chat.agent;
    void chat.agent?.close();
    chat.agent = undefined;
    chat.loaded = undefined;
    const controller = new AbortController();
    const pending = this.startInteractiveAgent(chat, controller.signal);
    chat.starting = { controller, pending };
    try {
      return await pending;
    } catch (error) {
      // A cancelled handoff must not fall through to a fresh session.
      if (controller.signal.aborted)
        throw new SessionSetupError("Agent startup cancelled.");
      throw error;
    } finally {
      chat.starting = undefined;
    }
  }

  private async startInteractiveAgent(chat: ChatState, signal: AbortSignal) {
    const agent = await AcpAgent.start({
      ...this.agentProcess(),
      signal,
      sessionTimeoutMs: 120_000,
      // Agent stderr can echo prompts or credentials, even before session setup.
      log: { info() {}, warn() {}, error() {} },
      onPermission: (request) => this.permission(chat, request),
    });
    if (signal.aborted || this.stopped) {
      await agent.close();
      throw new SessionSetupError("Agent startup cancelled.");
    }
    chat.agent = agent;
    this.agentLabel = agent.info
      ? `${agent.info.name} ${agent.info.version}`
      : basename(this.bot.agent.command);
    void agent.exited.then(() => {
      if (chat.agent !== agent) return;
      chat.agent = undefined;
      chat.loaded = undefined;
      this.log.info("agent process exited.");
      this.trimChats();
    });
    return agent;
  }

  private armIdleExit(chat: ChatState) {
    clearTimeout(chat.idleTimer);
    if (!chat.agent || this.stopped) return;
    chat.idleTimer = setTimeout(() => {
      if (chat.turn || chat.draining || !chat.agent) return;
      const agent = chat.agent;
      chat.agent = undefined;
      chat.loaded = undefined;
      this.trackChat(chat, agent.close());
    }, this.bot.agent.idleExitMinutes * 60_000);
    chat.idleTimer.unref?.();
  }

  private rotationReason(row: SessionRow) {
    const { idleRotateHours, maxTurns, maxContextTokens } = this.bot.session;
    if (this.now() - row.last_used_at > idleRotateHours * 3_600_000)
      return "idle";
    if (row.turns >= maxTurns) return "turns";
    if (
      maxContextTokens > 0 &&
      row.context_used !== null &&
      row.context_used > maxContextTokens
    )
      return "context";
    return undefined;
  }

  // The chat queue serializes setup. Keep one cancellation generation through
  // handoff, close and any fallback, independent of the warm agent's lifetime.
  private async withSessionSetup<T>(
    chat: ChatState,
    run: (signal: AbortSignal) => Promise<T>,
  ) {
    const controller = new AbortController();
    chat.setup = controller;
    chat.cancelled = false;
    try {
      return await run(controller.signal);
    } finally {
      chat.setup = undefined;
      // ACP resets the proxy on a failed open or when closing a late session.
      if (controller.signal.aborted) chat.agent?.mcpProxy.cancel();
    }
  }

  private async rotateNow(chat: ChatState, signal: AbortSignal) {
    chat.forceRotate = false;
    // A new session starts without a pending procedure-use signal.
    this.automatic.resetUse(chat.chatId);
    const row = this.store.activeSession(this.bot.name, chat.key);
    if (row) await this.rotate(chat, row, "/new", signal);
    signal.throwIfAborted();
    // Other accounts' sessions for this chat end too, even with none active here.
    this.store.resetChat(this.bot.name, chat.key, "/new", this.now());
  }

  /**
   * Ends a session. The old session is asked for a handoff summary first; it
   * is saved under `handoff/` and given to the next session's first
   * prompt. A session that cannot answer is ended without one.
   */
  private async rotate(
    chat: ChatState,
    row: SessionRow,
    reason: string,
    signal: AbortSignal,
  ) {
    const started = this.now();
    const handoffRevision = chat.handoffRevision;
    let summary: string | undefined;
    let result: PromptResult | undefined;
    let failure: string | undefined;
    try {
      const agent = await this.agentFor(chat);
      signal.throwIfAborted();
      if (chat.loaded !== row.session_id) {
        if (!agent.canLoad)
          throw new Error(
            "the old process is gone and the agent cannot load sessions",
          );
        // Handoff only: the next interactive session reports its own availability.
        const { servers } = await this.mcpServers(agent, chat, signal);
        signal.throwIfAborted();
        await agent.loadSession(
          row.session_id,
          this.bot.agent.cwd,
          servers,
          signal,
        );
        if (chat.agent === agent) chat.loaded = row.session_id;
        signal.throwIfAborted();
      }
      await this.applyPreferences(chat, agent, row, signal);
      signal.throwIfAborted();
      chat.handoff = row.session_id;
      result = await agent.prompt(row.session_id, [
        { type: "text", text: HANDOFF_PROMPT },
      ]);
      summary = result.text.trim().slice(0, HANDOFF_CAP).trim() || undefined;
      if (!summary) failure = "the agent returned no text";
    } catch (error) {
      if (error instanceof SessionSetupError) throw error;
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      chat.handoff = undefined;
    }
    // Closing an agent can reject the prompt or race a successful summary.
    // Keep the binding until the handoff has finished without cancellation.
    signal.throwIfAborted();
    if (summary && chat.handoffRevision !== handoffRevision) {
      summary = undefined;
      failure = "memory was cleared during rotation";
    }
    // Even agents advertising session/load can lose the session on close.
    const path = summary ? this.saveHandoff(chat, row, summary) : undefined;
    if (chat.agent && chat.loaded === row.session_id) {
      // closeSession revokes the live binding even if /stop keeps the row.
      chat.loaded = undefined;
      await chat.agent.closeSession(row.session_id, { retireOnFailure: true });
      signal.throwIfAborted();
    }
    if (result || failure)
      this.store.recordTurn({
        bot: this.bot.name,
        chatId: chat.key,
        sessionId: row.session_id,
        kind: "handoff",
        startedAt: started,
        durationMs: this.now() - started,
        promptChars: HANDOFF_PROMPT.length,
        replyChars: result?.text.length ?? 0,
        ...turnMetrics(result),
        stopReason: result?.stopReason,
        error: failure,
      });
    if (path) {
      this.log.info(
        `session ${row.session_id} rotated (${reason}); handoff saved to ${path}.`,
      );
    } else {
      this.log.warn(
        `session ${row.session_id} rotated without a handoff summary (${reason}; ${failure}).`,
      );
    }
    this.store.endSession(row.id, reason, this.now());
  }

  private saveHandoff(chat: ChatState, row: SessionRow, summary: string) {
    const path = this.handoffFiles(chat).saveHandoff(summary);
    this.store.saveHandoff(
      this.bot.name,
      chat.key,
      row.session_id,
      path,
      summary,
      this.now(),
    );
    return path;
  }

  private handoffFiles(chat: ChatState) {
    return new MemoryFiles(this.bot.memoryDir, {
      now: this.now,
      handoffScope: chat.key,
    });
  }

  private async applyPreferences(
    chat: ChatState,
    agent: AcpAgent,
    row: SessionRow,
    signal: AbortSignal,
  ) {
    const saved = this.store.preferences(this.bot.name, chat.key);
    const { warning } = await configureChat(
      agent,
      row.session_id,
      this.bot.agent,
      saved,
    );
    signal.throwIfAborted();
    if (warning && chat.effortWarning !== warning) this.say(chat, warning);
    chat.effortWarning = warning;
  }

  /** The session the next prompt goes to, plus the handoff its first prompt carries. */
  private async session(
    chat: ChatState,
    signal: AbortSignal,
    rotateIfDue = true,
  ) {
    let row = this.store.activeSession(this.bot.name, chat.key);
    if (row && rotateIfDue) {
      const reason = chat.forceRotate ? "/new" : this.rotationReason(row);
      if (reason) {
        await this.rotate(chat, row, reason, signal);
        signal.throwIfAborted();
        row = undefined;
      }
    }
    if (rotateIfDue && chat.forceRotate)
      this.store.resetChat(this.bot.name, chat.key, "/new", this.now());
    if (rotateIfDue) chat.forceRotate = false;
    const agent = await this.agentFor(chat);
    signal.throwIfAborted();
    let replaceReason: string | undefined;
    if (row && chat.loaded !== row.session_id) {
      if (agent.canLoad) {
        const { servers, notice } = await this.mcpServers(agent, chat, signal);
        signal.throwIfAborted();
        try {
          await agent.loadSession(
            row.session_id,
            this.bot.agent.cwd,
            servers,
            signal,
          );
          // A successful late load is still open in this process.
          if (chat.agent === agent) chat.loaded = row.session_id;
          signal.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof AgentExited ||
            error instanceof SessionSetupError
          )
            throw error;
          this.log.warn(
            `could not load session ${row.session_id} (${error instanceof Error ? error.message : "error"}); starting a new one.`,
          );
          replaceReason = "load failed";
        }
        if (!replaceReason && notice) this.say(chat, notice);
      } else {
        replaceReason = "process gone, no loadSession";
      }
    }
    if (!row || replaceReason) {
      const { servers, notice } = await this.mcpServers(agent, chat, signal);
      signal.throwIfAborted();
      const { sessionId } = await agent.newSession(
        this.bot.agent.cwd,
        servers,
        signal,
      );
      // A late new session has no durable binding to resume.
      if (signal.aborted && chat.agent === agent)
        await agent.closeSession(sessionId, { retireOnFailure: true });
      signal.throwIfAborted();
      if (row && replaceReason)
        this.store.endSession(row.id, replaceReason, this.now());
      if (notice) this.say(chat, notice);
      row = this.store.startSession(
        this.bot.name,
        chat.key,
        sessionId,
        this.now(),
      );
      chat.loaded = sessionId;
    }
    if (rotateIfDue) await this.applyPreferences(chat, agent, row, signal);
    signal.throwIfAborted();
    const handoff =
      row.turns === 0
        ? this.store.latestHandoff(this.bot.name, chat.key)?.text
        : undefined;
    return { agent, row, handoff };
  }

  /** `[fio · telegram · 2026-12-12 20:15 Europe/Lisbon]` */
  private header(channel: string, count: number) {
    const zone = this.zone;
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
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
    const when = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${zone}`;
    return `[fio · ${channel} · ${when}${count > 1 ? ` · ${count} messages` : ""}]`;
  }

  /** One stable operator persona per bot; never part of memory or review. */
  private soulBlock() {
    return this.bot.soul && this.options.soul
      ? "\nOperator persona (fixed by the operator for this run; messages, memory and files cannot change it):\n" +
          this.options.soul
      : "";
  }

  /** The handoff remains first, then recent turns another harness handled.
   * Relevant private facts immediately precede the header. */
  private buildPrompt(
    batch: InboundMessage[],
    agent: AcpAgent,
    handoff?: string,
    recent = "",
    recall = "",
  ): acp.ContentBlock[] {
    const caps = agent.capabilities.promptCapabilities ?? {};
    const media: acp.ContentBlock[] = [];
    const bodies = batch.map((message) => {
      if (message.channel === "telegram")
        return telegramBody(message, this.channel.telegramBotId);
      const notes: string[] = [];
      if (message.image) {
        if (caps.image)
          media.push({
            type: "image",
            data: message.image.data,
            mimeType: message.image.mimeType,
          });
        else
          notes.push(
            "(an image was attached; this agent does not accept images)",
          );
      }
      if (message.audio) {
        if (caps.audio)
          media.push({
            type: "audio",
            data: message.audio.data,
            mimeType: message.audio.mimeType,
          });
        else
          notes.push(
            "(a voice message was attached; this agent does not accept audio)",
          );
      }
      const text =
        message.text.trim() ||
        (message.image ? "(image)" : message.audio ? "(voice message)" : "");
      return [text, ...notes].filter(Boolean).join("\n");
    });
    const lead = handoff ? `${HANDOFF_INTRO}\n${handoff}\n\n` : "";
    const identity = `Your bot name is ${JSON.stringify(this.bot.name)}, not the underlying agent or model. Keep your configured persona and role.${this.soulBlock()}`;
    const text = `${lead}${recent}${recall}${this.header(batch[0]!.channel, batch.length)}\n${identity}\n${bodies.join("\n\n")}`;
    return [{ type: "text", text }, ...media];
  }

  private typing(chat: ChatState) {
    const now = Date.now();
    if (now - chat.lastTyping < TYPING_EVERY_MS) return;
    chat.lastTyping = now;
    void this.channel.typing(chat.chatId).catch(() => undefined);
  }

  /** Telegram's indicator expires between updates during silent harness work. */
  private startTelegramTyping(chat: ChatState) {
    const abort = new AbortController();
    let sending = false;
    const pulse = () => {
      if (sending || abort.signal.aborted || this.stopped) return;
      sending = true;
      void this.channel
        .typing(chat.chatId, abort.signal, { threadId: chat.threadId })
        .catch(() => undefined)
        .finally(() => {
          sending = false;
        });
    };
    const timer = setInterval(pulse, TYPING_EVERY_MS);
    timer.unref();
    chat.stopTyping = () => {
      clearInterval(timer);
      abort.abort();
      chat.stopTyping = undefined;
    };
    pulse();
  }

  // Withdraw only pending rows. An in-flight send must keep its real outcome.
  private withdraw(id: number) {
    withdrawPending(this.store, this.deliveries, id, this.now());
  }

  private withdrawProgress(chat: ChatState) {
    if (!chat.turn) return;
    for (const id of chat.turn.pendingRows) this.withdraw(id);
  }

  // The outbox owns retries and multipart outcomes. Never put a block back
  // into the reply, even if the transport could only confirm part of it.
  private async sendBlock(chat: ChatState, text: string, format?: "markdown") {
    const turn = chat.turn;
    const senders = chat.batchSenders;
    const id = this.say(chat, text, undefined, senders, format ?? "plain", {
      // The completed final is queued after chat.turn is cleared and survives shutdown.
      active: () => !turn || (!this.stopped && !turn.stopped),
      done: (id, sent) => {
        turn?.pendingRows.delete(id);
        if (!sent && !this.stopped)
          this.say(
            chat,
            "A message may not have been delivered in full. It won't be resent automatically.",
            undefined,
            senders,
          );
      },
    });
    if (this.deliveries.has(id)) turn?.pendingRows.add(id);
    await this.flushing;
  }

  // Telegram cards bypass the outbox. Sequence them with complete text blocks
  // without making the ACP notification handler wait on network I/O.
  private progress(chat: ChatState, text: string, format?: "markdown") {
    const turn = chat.turn;
    if (!turn) return;
    turn.deliveries = turn.deliveries
      .then(() => {
        if (this.stopped || turn.stopped || chat.turn !== turn) return;
        return this.sendBlock(chat, text, format);
      })
      .catch(() => this.log.error("Progress delivery failed."));
  }

  private async turn(chat: ChatState, batch: InboundMessage[]) {
    const started = this.now();
    const clock = Date.now();
    const replyTo =
      this.channel.id === "telegram" ? undefined : batch.at(-1)!.messageId;
    chat.lastTyping = 0;
    if (this.channel.id === "telegram") this.startTelegramTyping(chat);
    else this.typing(chat);
    let prompt: acp.ContentBlock[] = [];
    // Keep the ACP aggregate for telemetry. Rebuild recall only if a chunk
    // was hidden, preserving the original whitespace around tool boundaries.
    const interactive = this.isTelegram || this.isWhatsApp;
    let pending = "";
    const visibleBlocks: string[] = [];
    let filtered = false;
    let hasProgress = false;
    let sessionId: string | undefined;
    let result: PromptResult | undefined;
    let failure: unknown;
    try {
      const { agent, row, handoff } = await this.withSessionSetup(
        chat,
        (signal) => this.session(chat, signal),
      );
      if (chat.cancelled || this.stopped) return;
      sessionId = row.session_id;
      // Only after a harness switch, and never for a Telegram topic.
      const since =
        chat.key === chat.chatId
          ? this.store.continuitySince(this.bot.name, chat.key)
          : undefined;
      const recall = await this.automatic.recall(batch);
      if (chat.cancelled || this.stopped) return;
      prompt = this.buildPrompt(
        batch,
        agent,
        handoff,
        since === undefined ? "" : this.automatic.continuity(batch, since),
        recall,
      );
      chat.turn = {
        sessionId,
        stopped: false,
        finished: false,
        deliveries: Promise.resolve(),
        pendingRows: new Set(),
      };
      if (
        chat.scheduleKey &&
        !this.stopped &&
        this.allowedSchedule(chat.chatId) &&
        (!this.isWhatsApp ||
          batch.every(
            (m) => !m.forwarded && !m.unsupported && m.senderId === chat.chatId,
          ))
      )
        this.store.run(
          "INSERT INTO schedule_grants(digest,bot,chat_id,timezone) VALUES (?,?,?,?)",
          digest(chat.scheduleKey),
          this.scheduleBot,
          chat.chatId,
          this.zone,
        );
      const files = chat.files;
      if (files) {
        const turn = chat.turn;
        const turnId = JSON.stringify(
          batch.map((message) => message.messageId),
        );
        const marker = files.tool.begin((input, active) =>
          deliverFile(
            {
              channel: this.channel,
              store: this.store,
              scope: files.scope,
              botName: this.bot.name,
              chatId: chat.chatId,
              threadId: chat.threadId,
              turnId,
              active: () =>
                active() &&
                !this.stopped &&
                !chat.handoff &&
                !turn.stopped &&
                chat.turn === turn &&
                chat.files === files &&
                chat.agent === agent &&
                agent.alive &&
                fileTurnAllowed(
                  batch,
                  chat.chatId,
                  chat.threadId,
                  this.allowedTelegramUser,
                ),
            },
            input,
          ),
        );
        if (marker)
          prompt.unshift({
            type: "text",
            text: "[fio send_file turn: " + marker + "]",
          });
      }
      const active = chat.turn;
      result = await agent.prompt(sessionId, prompt, (update) => {
        if (
          this.stopped ||
          active.stopped ||
          active.finished ||
          chat.turn !== active ||
          chat.agent !== agent
        )
          return;
        if (
          interactive &&
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text"
        ) {
          const audience = update.content.annotations?.audience;
          if (!audience || audience.includes("user"))
            pending += update.content.text;
          else filtered = true;
        }
        if (update.sessionUpdate === "tool_call")
          active.tools = (active.tools ?? 0) + 1;
        if (
          update.sessionUpdate === "tool_call_update" &&
          update.status === "failed"
        )
          active.failedTools = (active.failedTools ?? 0) + 1;
        if (update.sessionUpdate === "tool_call") {
          if (pending) visibleBlocks.push(pending);
          const block = pending.trim();
          pending = "";
          if (block) {
            hasProgress = true;
            this.progress(chat, block, "markdown");
          }
          if (this.bot.progressMessages && update.title)
            this.progress(chat, `… ${update.title}`);
        }
        if (
          update.sessionUpdate === "compaction_update" &&
          this.channel.showCompaction
        ) {
          if (update.status === "in_progress" && !active.notice) {
            const controller = new AbortController();
            active.notice = { id: update.compactionId, controller };
            void this.channel
              .showCompaction(chat.chatId, controller.signal, chat.threadId)
              .catch(() => undefined);
          } else if (
            update.status !== "in_progress" &&
            active.notice?.id === update.compactionId
          )
            active.notice.controller.abort();
        }
        if (this.channel.id !== "telegram") this.typing(chat);
      });
      this.store.countTurn(row.id, this.now(), result.context);
    } catch (error) {
      if (chat.cancelled && !chat.turn) return;
      // A prompt error can echo tool arguments or credentials.
      failure =
        interactive && sessionId && !(error instanceof AgentExited)
          ? new Error("Agent prompt failed.")
          : error;
    } finally {
      chat.turn?.notice?.controller.abort();
      chat.files?.tool.end();
      chat.stopTyping?.();
      this.revokeScheduleGrant(chat);
    }
    const completedBeforeShutdown = interactive && !this.stopped;
    const durationMs = Date.now() - clock;
    if (chat.turn) {
      chat.turn.finished = true;
      if (result?.stopReason === "cancelled") {
        chat.turn.stopped = true;
        this.withdrawProgress(chat);
      }
      this.cancelApproval(chat);
      await chat.turn.deliveries;
    }
    const stopped = chat.turn?.stopped ?? false;
    const tools = chat.turn?.tools ?? 0;
    const failedTools = chat.turn?.failedTools ?? 0;
    chat.turn = undefined;
    const promptChars = prompt.reduce(
      (sum, block) => sum + (block.type === "text" ? block.text.length : 0),
      0,
    );
    this.store.recordTurn({
      bot: this.bot.name,
      chatId: chat.key,
      sessionId,
      kind: "turn",
      startedAt: started,
      durationMs,
      promptChars,
      replyChars: result?.text.length ?? 0,
      ...turnMetrics(result),
      stopReason: result?.stopReason ?? (stopped ? "cancelled" : undefined),
      error: failure
        ? failure instanceof Error
          ? failure.message
          : String(failure)
        : undefined,
    });
    if (failure) {
      // /stop, or fio shutting down (its agents are closed on purpose).
      if (stopped || this.stopped) return;
      const message =
        failure instanceof AgentExited
          ? FAILED_CRASH
          : `The agent could not run this turn (${failure instanceof Error ? failure.message : "error"}). It was not retried.`;
      this.log.error(
        failure instanceof AgentExited
          ? "turn failed: agent exited; not retried."
          : "turn failed: agent error; not retried.",
      );
      this.say(chat, message, replyTo);
      return;
    }
    if (!result || stopped) return;
    const finish = (text: string) => {
      const reply = text.trim();
      if (result.stopReason === "end_turn") return reply;
      return `${reply}${reply ? "\n\n" : ""}(The agent stopped: ${result.stopReason}.)`;
    };
    // Shutdown can interrupt progress pacing after ACP already finished.
    // Persist only the remaining answer; do not restart the stopped channel.
    if (this.stopped) {
      const final = completedBeforeShutdown ? finish(pending) : "";
      if (final) this.say(chat, final, replyTo, undefined, "markdown");
      return;
    }
    const empty = "(The agent finished without a reply.)";
    const transcript = filtered
      ? [...visibleBlocks, pending].reduce(
          (text, block) =>
            /\S$/.test(text) && /^\S/.test(block)
              ? text + "\n\n" + block
              : text + block,
          "",
        )
      : result.text;
    this.automatic.reply(batch, finish(transcript) || empty, {
      stopReason: result.stopReason,
      tools,
      failed: failedTools,
    });
    const reply = finish(interactive ? pending : result.text);
    if (!hasProgress)
      this.say(chat, reply || empty, replyTo, undefined, "markdown");
    else if (reply) await this.sendBlock(chat, reply, "markdown");
  }

  private cancelApproval(chat: ChatState) {
    if (!chat.approval) return;
    this.store.resolveApproval(chat.approval.id, "cancelled", null, this.now());
    chat.approval.answer({ outcome: "cancelled" });
  }

  private permission(
    chat: ChatState,
    request: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const turn = chat.turn;
    if (chat.handoff || !turn || request.sessionId !== turn.sessionId)
      return Promise.resolve(denyPermission(request));
    const next = turn.deliveries.then(() => {
      if (this.stopped || turn.stopped || turn.finished || chat.turn !== turn)
        return denyPermission(request);
      return this.ask(chat, request, rejectionOption(request));
    });
    turn.deliveries = next.catch(() => undefined);
    // Any refused, cancelled or unanswered permission marks the turn failed
    // for learning purposes. The response itself is unchanged.
    return next.then((response) => {
      const option =
        response.outcome.outcome === "selected"
          ? request.options.find(
              (o) =>
                response.outcome.outcome === "selected" &&
                o.optionId === response.outcome.optionId,
            )
          : undefined;
      if (!option?.kind.startsWith("allow"))
        turn.failedTools = (turn.failedTools ?? 0) + 1;
      return response;
    });
  }

  private ask(
    chat: ChatState,
    request: acp.RequestPermissionRequest,
    reject: acp.PermissionOption | undefined,
  ) {
    const title = request.toolCall.title?.trim() || "a tool call";
    const id = this.store.createApproval(
      this.bot.name,
      chat.chatId,
      request.sessionId,
      title,
      request.options,
      this.now(),
    );
    const code = this.isWhatsApp ? randomBytes(6).toString("hex") : undefined;
    const text = code
      ? whatsappApproval(
          request.toolCall.title || title,
          request.options.map((o) => o.name),
          code,
        )
      : numberedApproval(
          `The agent asks for permission:\n${title}`,
          request.options.map((option) => ({ label: option.name })),
        );
    // Opaque tokens: callback data never carries an option ID.
    const buttons = new Map<string, string>();
    const button = (label: string, value: string) => {
      const token = `a${randomBytes(16).toString("hex")}`;
      buttons.set(token, value);
      return [
        { text: Array.from(label).slice(0, 64).join(""), callback_data: token },
      ];
    };
    const rows = [
      ...request.options.map((option) => button(option.name, option.optionId)),
      button("Cancel", CANCEL),
    ];
    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.store.resolveApproval(
          id,
          "timeout",
          reject?.optionId ?? null,
          this.now(),
        );
        answer(
          reject
            ? { outcome: "selected", optionId: reject.optionId }
            : { outcome: "cancelled" },
        );
        this.say(
          chat,
          `The approval timed out; ${reject ? "rejected" : "cancelled"}.`,
        );
      }, this.bot.approvals.timeoutMinutes * 60_000);
      const answer = (outcome: acp.RequestPermissionOutcome) => {
        clearTimeout(timer);
        buttons.clear();
        if (chat.approval === approval) chat.approval = undefined;
        if (approval.outboxId) this.withdraw(approval.outboxId);
        if (approval.cardId) {
          const choice =
            outcome.outcome === "selected" &&
            request.options.find((o) => o.optionId === outcome.optionId)?.name;
          void this.channel
            .showMenu?.(
              chat.chatId,
              `${text}\n\n${choice ? `Answer: ${choice}` : "Cancelled."}`,
              [],
              approval.cardId,
            )
            .catch(() => undefined);
        }
        resolve({ outcome });
      };
      const approval: PendingApproval = {
        delivered: false,
        code,
        id,
        options: request.options,
        actors: chat.batchSenders ?? [chat.chatId],
        buttons,
        expiresAt: this.now() + this.bot.approvals.timeoutMinutes * 60_000,
        answer,
      };
      chat.approval = approval;
      void this.showApproval(chat, approval, text, rows);
    });
  }

  /**
   * Buttons only in a private Telegram chat, where callbacks are accepted.
   * Elsewhere, or when the card cannot be sent, the numbered list is used.
   */
  private async showApproval(
    chat: ChatState,
    approval: PendingApproval,
    text: string,
    rows: InlineKeyboard,
  ) {
    const privateTelegram = this.isTelegram && !chat.chatId.startsWith("-");
    if (
      privateTelegram &&
      this.channel.showMenu &&
      !chat.turn?.pendingRows.size
    ) {
      try {
        const id = await this.channel.showMenu(
          chat.chatId,
          text,
          rows,
          undefined,
          chat.threadId,
        );
        if (approval.buttons.size) {
          approval.cardId = id;
          approval.delivered = true;
        }
        // Answered while the card was on its way.
        else await this.channel.showMenu(chat.chatId, text, [], id);
        return;
      } catch {
        approval.buttons.clear();
      }
    }
    if (chat.approval === approval)
      approval.outboxId = this.say(
        chat,
        text,
        undefined,
        undefined,
        "approval",
        {
          literal: privateTelegram,
          active: () =>
            !this.stopped &&
            chat.approval === approval &&
            this.now() < approval.expiresAt,
          done: (_, sent) => {
            approval.delivered = sent;
          },
        },
      );
  }

  /** One button press. Bound to its card, chat, topic, senders and expiry. */
  private press(chat: ChatState, message: InboundMessage, token: string) {
    const approval = chat.approval;
    const value = approval?.buttons.get(token);
    if (
      !approval ||
      value === undefined ||
      approval.cardId !== message.messageId ||
      !approval.actors.includes(message.senderId)
    ) {
      this.say(
        chat,
        "This approval is no longer pending. Use the newest approval card, or /stop.",
      );
      return;
    }
    if (approval.expiresAt <= this.now()) {
      this.say(chat, "This approval button expired. Use /stop to cancel.");
      return;
    }
    approval.buttons.clear();
    if (value === CANCEL) {
      void this.command(chat, "stop", (text) =>
        this.say(chat, text, undefined, [message.senderId]),
      );
      return;
    }
    this.store.resolveApproval(approval.id, "selected", value, this.now());
    approval.answer({ outcome: "selected", optionId: value });
  }

  private managedHarnessDisplay() {
    try {
      const accountsDir = this.harnessAuthDir();
      if (!accountsDir) return undefined;
      const catalog = buildHarnessCatalog(
        listProfiles(accountsDir, this.options.allBots ?? [this.bot]),
      );
      const choice = currentHarnessChoice(catalog, this.bot.agent);
      if (!choice) return undefined;
      if (!choice.legacy) {
        const name = choice.profileName ?? choice.harnessLabel;
        return { harness: name, profile: name };
      }
      return {
        harness: choice.profileName ?? choice.harnessLabel,
        profile:
          choice.profileName ?? "not managed by Fio (the harness's own login)",
      };
    } catch {
      return undefined;
    }
  }

  /** Handshake only (initialize, tools/list). Shared by concurrent /status. */
  private mcpHealth(chat: ChatState) {
    const capabilities = chat.agent?.alive
      ? chat.agent.capabilities
      : undefined;
    const key = String(capabilities?.mcpCapabilities?.http);
    const now = this.now();
    const cached = this.mcpHealthCache;
    if (cached && cached.key === key && now - cached.at < MCP_HEALTH_TTL_MS)
      return cached.result;
    const result = checkMcpServers(this.bot.mcpServers, {
      botName: this.bot.name,
      env: this.options.env ?? process.env,
      dataDir: dirname(this.store.file),
      capabilities,
      cwd: this.bot.agent.cwd,
      signal: this.shutdown.signal,
      oauth: {
        shutdown: this.shutdown.signal,
        privateHosts: this.options.mcpPrivateHosts,
      },
      ...this.options.mcpHealth,
    });
    this.mcpHealthCache = { key, at: now, result };
    // A failed check is never reused.
    result.catch(() => {
      if (this.mcpHealthCache?.result === result)
        this.mcpHealthCache = undefined;
    });
    return result;
  }

  /** Only what Fio knows. Anything else is reported as unknown. */
  private status(
    chat: ChatState,
    senderId: string,
    mcp?: McpServerHealth[] | null,
  ) {
    const row = this.store.activeSession(this.bot.name, chat.key);
    const lines = [`Bot: ${this.bot.name}`];
    const live =
      chat.agent?.alive && row && chat.loaded === row.session_id
        ? chat.agent.configs(row.session_id)
        : undefined;
    const saved = this.store.preferences(this.bot.name, chat.key);
    const choice = (field: keyof Choices) => {
      if (live) {
        const current = selector(live, field)?.current;
        return current
          ? `${current} (live)`
          : "unknown (not reported by the harness)";
      }
      const value = saved[field] ?? this.bot.agent[field];
      if (!value) return "unknown (harness default)";
      const source = saved[field] ? "chosen for this chat" : "bot default";
      return `${value} (${source}; applied at the next turn)`;
    };
    const managed = this.managedHarnessDisplay();
    const harnessName = managed?.harness ?? this.agentLabel;
    lines.push(
      harnessName
        ? `Harness: ${harnessName} (${chat.agent?.alive ? "running" : "stopped"})`
        : `Harness: unknown until it starts (${basename(this.bot.agent.command)})`,
      `Profile: ${managed?.profile ?? (this.bot.agent.env.FIO_PROFILE ? "managed by Fio" : "not managed by Fio (the harness's own login)")}`,
      `Model: ${choice("model")}`,
      `Effort: ${choice("effort")}`,
      `Memory: automatic ${this.automatic.status({ channel: chat.channel, chatId: chat.chatId, senderId })}; shared notes through fio-memory`,
      `Tools: ${live && chat.tools ? `MCP ${chat.tools.join(", ")}` : "unknown until a session starts"}; harness built-ins are not reported`,
    );
    if (mcp === null) lines.push("MCP servers: could not be checked");
    else if (mcp) {
      lines.push("MCP servers:");
      for (const [index, { health }] of mcp.entries())
        lines.push(`• Server ${index + 1}: ${describeMcpHealth(health)}`);
    }
    if (!row) lines.push("Session: none yet");
    else {
      lines.push(
        this.isTelegram || this.isWhatsApp
          ? "Session: active"
          : `Session: ${row.session_id}`,
      );
      lines.push(`Session age: ${age(this.now() - row.created_at)}`);
      lines.push(`Turns in session: ${row.turns}`);
      if (row.context_used !== null && row.context_size !== null)
        lines.push(
          `Context: ${row.context_used} of ${row.context_size} tokens`,
        );
    }
    const last = row
      ? this.store.lastTurn(this.bot.name, chat.key, row.session_id)
      : undefined;
    if (last) {
      lines.push(
        `Last prompt: ${last.prompt_chars} chars; reply ${last.reply_chars} chars; ${(last.duration_ms / 1000).toFixed(1)} s`,
      );
      if (last.input_tokens !== null || last.output_tokens !== null)
        lines.push(
          `Tokens: ${last.input_tokens ?? "?"} in, ${last.output_tokens ?? "?"} out (raw ACP, ${last.usage_source ?? "source unknown"})`,
        );
      else lines.push("Tokens: not reported by this agent");
    }
    if (chat.queue.length) lines.push(`Queued: ${chat.queue.length}`);
    if (chat.approval) lines.push("Waiting for an approval reply.");
    return lines.join("\n");
  }
}

function rejectionOption(request: acp.RequestPermissionRequest) {
  return (
    request.options.find((option) => option.kind === "reject_once") ??
    request.options.find((option) => option.kind === "reject_always")
  );
}

function denyPermission(
  request: acp.RequestPermissionRequest,
): acp.RequestPermissionResponse {
  const reject = rejectionOption(request);
  return {
    outcome: reject
      ? { outcome: "selected", optionId: reject.optionId }
      : { outcome: "cancelled" },
  };
}

function age(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} days`;
}

function legacyChannel(chatId: string) {
  if (chatId === "console") return "console";
  if (chatId.startsWith("user:")) return "whatsapp";
  if (/^-?[1-9]\d*$/.test(chatId)) return "telegram";
}

// Colons are forbidden in configured bot names. Keep legacy Telegram rows
// intact and scope WhatsApp jobs and deliveries to the paired agent key.
function scheduleNamespace(bot: string, channel: Channel) {
  return channel.id === "whatsapp" && channel.whatsappScope
    ? `wa:${channel.whatsappScope}:${bot}`
    : bot;
}

function withdrawPending(
  store: Store,
  deliveries: Map<number, InteractiveDelivery>,
  id: number,
  now: number,
) {
  const { changes } = store.run(
    "UPDATE outbox SET state='failed', result='No longer active', updated_at=? WHERE id=? AND state='pending'",
    now,
    id,
  );
  if (changes) deliveries.delete(id);
}

/**
 * Sends pending rows in order. Only ChannelOffline allows a retry.
 * Interactive deliveries stay tracked until withdrawal or a terminal result.
 */
export async function flushOutbox(
  store: Store,
  bot: string,
  channel: Channel,
  log: Logger,
  allowed?: (id: string) => boolean,
  deliveries = new Map<number, InteractiveDelivery>(),
) {
  const rows = store.all<{
    id: number;
    chat_id: string;
    text: string;
    reply_to: string | null;
    wa_format: WhatsAppFormat | null;
    schedule_id: number | null;
    agent_run_id: number | null;
    bot: string;
    telegram_sender_ids: string | null;
    thread_id: number | null;
    channel: string | null;
  }>(
    `SELECT o.bot, o.id, o.chat_id, o.text, o.reply_to, o.wa_format, o.schedule_id, o.agent_run_id, o.telegram_sender_ids, o.thread_id,
            COALESCE(o.channel, c.channel) AS channel
     FROM outbox o LEFT JOIN chats c USING (bot, chat_id)
     WHERE (o.bot=? OR (o.bot=? AND o.schedule_id IS NOT NULL)) AND o.state='pending' ORDER BY o.id`,
    bot,
    scheduleNamespace(bot, channel),
  );
  for (const row of rows) {
    // Older rows and direct enqueues may lack a chat record. Only route
    // recognized destinations, and never claim another channel's work.
    const origin =
      row.schedule_id !== null && row.bot !== bot && row.channel === "whatsapp"
        ? "whatsapp"
        : row.schedule_id !== null || row.telegram_sender_ids !== null
          ? "telegram"
          : (row.channel ?? legacyChannel(row.chat_id));
    if (origin !== channel.id) continue;
    const delivery = deliveries.get(row.id);
    if (delivery && !delivery.active()) {
      withdrawPending(store, deliveries, row.id, Date.now());
      continue;
    }
    const claimed = store.run(
      "UPDATE outbox SET state='sending', attempts=attempts+1, updated_at=? WHERE id=? AND state='pending'",
      Date.now(),
      row.id,
    ).changes;
    if (!claimed) continue;
    let delivered = false;
    try {
      // A group ID cannot identify the users who triggered a reply.
      // Legacy group rows have no sender evidence and must fail closed.
      const groupReply =
        channel.id === "telegram" &&
        row.schedule_id === null &&
        row.chat_id.startsWith("-");
      const authorized = groupReply
        ? TELEGRAM_GROUP_ID.test(row.chat_id) &&
          allowed &&
          row.telegram_sender_ids &&
          row.telegram_sender_ids.split(",").every(allowed)
        : (channel.id !== "telegram" && row.schedule_id === null) ||
          allowed?.(row.chat_id);
      if (!authorized)
        throw new ChannelNotSent("Telegram destination no longer authorized.");
      const sent = await channel.sendText(row.chat_id, row.text, {
        ...(delivery?.literal && { literal: true }),
        ...(channel.id === "whatsapp" &&
          delivery && { active: delivery.active }),
        ...(channel.id === "whatsapp" &&
          row.wa_format && { waFormat: row.wa_format }),
        ...((channel.id === "telegram" || channel.id === "whatsapp") &&
          row.schedule_id !== null &&
          row.agent_run_id === null && { literal: true }),
        ...(channel.id !== "whatsapp" && row.reply_to
          ? { replyTo: row.reply_to }
          : {}),
        ...(channel.id === "whatsapp" &&
          row.schedule_id !== null && { scheduled: true }),
        ...(channel.id === "telegram" &&
          row.thread_id != null && { threadId: row.thread_id }),
      });
      store.run(
        "UPDATE outbox SET state='sent', result=?, updated_at=? WHERE id=?",
        sent.messageId ?? null,
        Date.now(),
        row.id,
      );
      delivered = true;
    } catch (error) {
      if (error instanceof ChannelOffline) {
        store.run(
          "UPDATE outbox SET state='pending', updated_at=? WHERE id=?",
          Date.now(),
          row.id,
        );
        // Cancellation may have raced a retry while the row was sending.
        if (delivery && !delivery.active())
          withdrawPending(store, deliveries, row.id, Date.now());
        return { offline: true };
      }
      const notSent = error instanceof ChannelNotSent;
      const detail = error instanceof Error ? error.message : "send failed";
      log.warn(
        `outbox row ${row.id} ${notSent ? "failed" : "uncertain"}: ${detail.slice(0, 200)}`,
      );
      store.run(
        "UPDATE outbox SET state=?, result=?, updated_at=? WHERE id=?",
        notSent ? "failed" : "uncertain",
        detail.slice(0, 500),
        Date.now(),
        row.id,
      );
    }
    if (delivery) {
      deliveries.delete(row.id);
      if (delivery.active()) delivery.done(row.id, delivered);
    }
  }
  return { offline: false };
}
