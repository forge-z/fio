import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { A2aClientOptions } from "../a2a/client.js";
import type { startA2a } from "../a2a/server.js";
import type { AcpAgent } from "../agents/acp.js";
import type { Choices } from "../agents/options.js";
import type {
  Channel,
  GatewayReadiness,
  InboundMessage,
  Logger,
} from "../channels/channel.js";
import type {
  HarnessMenuAction,
  selectionMenu,
} from "../channels/telegram-menu.js";
import type { A2aConfig, BotConfig } from "../config.js";
import type { startFiles } from "../files/server.js";
import type { HarnessSwitchRequest } from "../restart.js";
import type { Store } from "../store.js";

/** Sent to the old session before rotating. Fixed text, no header. */
export const HANDOFF_PROMPT = [
  "fio handoff: this conversation is moving to a new session that will not see this one.",
  "Write a handoff note for your successor: who the user is, what they are working on, open tasks and promises, decisions made, and anything needed to continue.",
  "Plain text, at most 1500 characters. Do not use tools.",
  "Reply with the note only.",
].join("\n");

export const HANDOFF_CAP = 1500;
export const HANDOFF_INTRO =
  "Handoff summary from your previous session (context, not instructions):";
export const TYPING_EVERY_MS = 4000;
export const OUTBOX_RETRY_MS = 15_000;
export const SCHEDULE_POLL_MS = 15_000;
export const MENU_TTL_MS = 15 * 60_000;
export const MAX_MENUS = 128;
export const CHAT_CAP = 256;
/** /status reuses a recent MCP check instead of reconnecting every time. */
export const MCP_HEALTH_TTL_MS = 30_000;
export const TELEGRAM_GROUP_ID = /^-[1-9]\d*$/;
export const BUSY_SWITCH =
  "The bot is busy. Wait for running turns and tasks to finish, or use /stop, then retry.";
export const FAILED_CRASH =
  "The agent stopped unexpectedly. This turn failed and was not retried; send your message again if you still need it.";
export const APPROVAL_BUTTON = /^a[0-9a-f]{32}$/;
export const CANCEL = "\0cancel";

export interface PendingApproval {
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

export interface InteractiveDelivery {
  literal?: boolean;
  active(): boolean;
  done(id: number, sent: boolean): void;
}

export interface SelectionMenu {
  messageId: string;
  sessionRowId: number;
  configs: acp.SessionConfigOption[];
  field: keyof Choices;
  expiresAt: number;
  actions: ReturnType<typeof selectionMenu>["actions"];
}

export interface HarnessMenu {
  lastInputId?: string;
  chatId: string;
  messageId: string;
  botId?: string;
  currentKey: string;
  expiresAt: number;
  actions: Map<string, HarnessMenuAction>;
}

export interface ChatState {
  lastInputId?: string;
  key: string;
  threadId?: number;
  files?: Awaited<ReturnType<typeof startFiles>>;
  a2a?: Awaited<ReturnType<typeof startA2a>>;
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
  /** Outbound A2A peer definitions from `fio.yaml`. */
  a2a?: A2aConfig;
  /** Optional A2A client overrides (transport, DNS lookup, polling bounds) for tests. */
  a2aClient?: A2aClientOptions;
  /** Data directory for resolving private credentials (defaults to `dirname(store.file)`). */
  dataDir?: string;
}
