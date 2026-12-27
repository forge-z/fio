import type { TelegramMenuMode } from "../config.js";

export type CommandChannel = "telegram" | "whatsapp" | "console";

export type CommandName =
  | "start"
  | "approve"
  | "new"
  | "stop"
  | "status"
  | "telemetry"
  | "crons"
  | "memory"
  | "recall"
  | "forget"
  | "remember"
  | "skill"
  | "model"
  | "thinking"
  | "harness"
  | "menu"
  | "help";

export type BasicCommand = "new" | "stop" | "status" | "help";

export interface TelegramMenuEntry {
  command: CommandName;
  description: string;
  group: boolean;
}

export interface CommandSpec {
  readonly name: CommandName;
  readonly channels: readonly CommandChannel[];
  /** Whether `/cmd <args>` is recognized; false means exact `/cmd[@bot]` only. */
  readonly acceptsArgs: boolean;
  /** Blocked for non-owners on WhatsApp so unauthorized senders cannot invoke controls. */
  readonly ownerOnlyWhatsApp: boolean;
  /** Telegram Bot API setMyCommands metadata, ordered by `order`. */
  readonly telegramMenu?: {
    readonly description: string;
    readonly group: boolean;
    readonly order: number;
  };
  /** Help lines rendered for default (Telegram/console) and WhatsApp channels. */
  readonly help: {
    readonly default?: readonly string[];
    readonly whatsapp?: readonly string[];
  };
}

/**
 * Single source of truth for all slash commands across Telegram, WhatsApp, and
 * console: Telegram Bot API menu, channel help text, parsing, and access guards.
 */
export const COMMAND_REGISTRY: readonly CommandSpec[] = [
  {
    name: "start",
    channels: ["telegram", "whatsapp"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Start using Fio",
      group: true,
      order: 4,
    },
    help: {
      default: ["/start - start using Fio (Telegram)"],
      whatsapp: ["/start - show commands"],
    },
  },
  {
    name: "approve",
    channels: ["whatsapp"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    help: {
      whatsapp: ["/approve <code> <number> - answer a pending approval"],
    },
  },
  {
    name: "new",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: false,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Start a new session",
      group: true,
      order: 6,
    },
    help: {
      default: [
        "/new - start a new session (the agent writes a handoff summary first)",
      ],
    },
  },
  {
    name: "stop",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: false,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Cancel the current turn",
      group: true,
      order: 5,
    },
    help: {
      default: ["/stop - cancel the running turn and drop queued messages"],
    },
  },
  {
    name: "status",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: false,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Show harness, model, memory, tools and session",
      group: true,
      order: 90,
    },
    help: {
      default: [
        "/status - agent, session age, turns, last prompt size and usage",
      ],
    },
  },
  {
    name: "telemetry",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Show usage for this private chat",
      group: false,
      order: 12,
    },
    help: {
      default: [
        "/telemetry [hours|30d|90d] - this chat's usage and health (1-168 hours, default 24)",
      ],
    },
  },
  {
    name: "crons",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Manage reminders and agent tasks in this private chat",
      group: false,
      order: 11,
    },
    help: {
      default: ["/crons - manage reminders and agent tasks (private Telegram)"],
      whatsapp: ["/crons - Manage reminders and agent tasks"],
    },
  },
  {
    name: "memory",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Private automatic memory status and controls",
      group: false,
      order: 10,
    },
    help: {
      default: [
        "/memory [status|profile|digest|off|on] - private automatic memory",
      ],
    },
  },
  {
    name: "recall",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Search this private chat's transcript",
      group: false,
      order: 8,
    },
    help: {
      default: [
        "/recall [user|assistant] <words> | #id | clear - private transcript; use #id for context, --since and --until for UTC date filters",
      ],
    },
  },
  {
    name: "forget",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Delete private facts and transcript entries",
      group: false,
      order: 9,
    },
    help: {
      default: [
        "/forget <words|all> - delete private facts and transcript entries",
      ],
    },
  },
  {
    name: "remember",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Save a note to shared bot memory",
      group: true,
      order: 7,
    },
    help: {
      default: [
        "/remember profile|durable|daily <text> - save one shared bot memory",
      ],
    },
  },
  {
    name: "skill",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "List or read local skills",
      group: true,
      order: 14,
    },
    help: {
      default: [
        "/skill [name] - list or read local skills",
        "/skill promote #ID private|shared - preview promotion (owner opt-in)",
      ],
    },
  },
  {
    name: "model",
    channels: ["telegram", "whatsapp"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Choose the chat model",
      group: false,
      order: 1,
    },
    help: {
      default: ["/model [id] - choose the chat model (Telegram)"],
      whatsapp: ["/model [id] - choose the chat model"],
    },
  },
  {
    name: "thinking",
    channels: ["telegram", "whatsapp"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Choose reasoning effort",
      group: false,
      order: 2,
    },
    help: {
      default: [
        "/thinking [id] - choose reasoning effort (Telegram)",
        "/model reset - clear both chat choices and end the session (Telegram)",
      ],
      whatsapp: [
        "/thinking [id] - choose reasoning effort",
        "/model reset - clear both chat choices and end the session",
      ],
    },
  },
  {
    name: "menu",
    channels: ["telegram"],
    acceptsArgs: false,
    ownerOnlyWhatsApp: false,
    telegramMenu: {
      description: "Open the inline command menu",
      group: false,
      order: 3,
    },
    help: {
      default: ["/menu - open the inline command menu (private Telegram)"],
    },
  },
  {
    name: "harness",
    channels: ["telegram", "whatsapp"],
    acceptsArgs: true,
    ownerOnlyWhatsApp: true,
    help: {
      default: [
        "/harness [list|current|recovery|use <name>] - review or switch the bot harness (private Telegram)",
      ],
      whatsapp: [
        "/harness [list|current|recovery|use <name>] - review or switch the bot harness",
        "/harness confirm <code> | /harness cancel - confirm within 60 seconds or cancel",
      ],
    },
  },
  {
    name: "help",
    channels: ["telegram", "whatsapp", "console"],
    acceptsArgs: false,
    ownerOnlyWhatsApp: true,
    telegramMenu: {
      description: "Show Fio commands",
      group: true,
      order: 91,
    },
    help: {
      default: ["/help - this list"],
    },
  },
];

const COMMAND_BY_NAME = new Map<string, CommandSpec>(
  COMMAND_REGISTRY.map((spec) => [spec.name, spec]),
);

const WHATSAPP_OWNER_COMMANDS = new Set<string>(
  COMMAND_REGISTRY.filter((spec) => spec.ownerOnlyWhatsApp).map(
    (spec) => spec.name,
  ),
);

export interface ParsedSlashCommand {
  name: CommandName;
  args: string;
  hasArgs: boolean;
}

/**
 * Parses a slash command against `COMMAND_REGISTRY`. Respects `acceptsArgs`
 * so commands like `/new extra` fall through to the agent as normal text.
 */
export function parseSlashCommand(
  text: string,
): ParsedSlashCommand | undefined {
  const match = /^\/([a-z]+)(?:@[\w.]+)?(?:\s+([\s\S]+))?$/i.exec(text.trim());
  if (!match) return undefined;
  const spec = COMMAND_BY_NAME.get(match[1]!.toLowerCase());
  if (!spec) return undefined;
  const args = match[2] ?? "";
  if (!spec.acceptsArgs && args.length > 0) return undefined;
  return { name: spec.name, args, hasArgs: match[2] !== undefined };
}

/** Matches any registered WhatsApp owner-only slash command prefix. */
export function isWhatsAppControlCommand(text: string): boolean {
  const match = /^\/([a-z]+)\b/i.exec(text.trim());
  return !!match && WHATSAPP_OWNER_COMMANDS.has(match[1]!.toLowerCase());
}

/** Commands allowed during a private temporary Telegram conversation. */
export function isTemporaryControlCommand(text: string): boolean {
  const control = text.replace(/^(\/\w+)@[\w.]+(?=\s|$)/, "$1");
  return /^\/(?:harness(?:\s+(?:list|current|recovery|use [\w. -]+))?|forget(?:\s+.+)?|new|stop|memory(?:\s+(?:off|on|status))?|recall clear|model reset)$/i.test(
    control,
  );
}

/** Builds channel help text directly from `COMMAND_REGISTRY`. */
export function formatHelp(target: "default" | "whatsapp"): string {
  const lines: string[] = [
    target === "whatsapp" ? "Private WhatsApp commands:" : "Commands:",
  ];
  for (const spec of COMMAND_REGISTRY) {
    if (target === "whatsapp" && !spec.channels.includes("whatsapp")) continue;
    const entries =
      target === "whatsapp"
        ? (spec.help.whatsapp ?? spec.help.default)
        : spec.help.default;
    if (entries) lines.push(...entries);
  }
  lines.push("Anything else goes to the agent.");
  return lines.join("\n");
}

/** Derives Telegram's Bot API `setMyCommands` menu from `COMMAND_REGISTRY`. */
export function telegramMenuCommands(
  mode: TelegramMenuMode = "essential",
  skillsEnabled = false,
): TelegramMenuEntry[] {
  const entries = telegramInlineCommands(skillsEnabled);
  return mode === "complete"
    ? entries
    : entries
        .filter(({ command }) => command === "menu")
        .map((entry) => ({ ...entry, group: true }));
}

export function telegramInlineCommands(
  skillsEnabled = false,
): TelegramMenuEntry[] {
  return COMMAND_REGISTRY.filter(
    (
      spec,
    ): spec is CommandSpec & {
      telegramMenu: NonNullable<CommandSpec["telegramMenu"]>;
    } =>
      spec.telegramMenu !== undefined &&
      (spec.name !== "skill" || skillsEnabled),
  )
    .sort((a, b) => a.telegramMenu.order - b.telegramMenu.order)
    .map((spec) => ({
      command: spec.name,
      description: spec.telegramMenu.description,
      group: spec.telegramMenu.group,
    }));
}

export const HELP_TEXT = formatHelp("default");
export const WHATSAPP_HELP = formatHelp("whatsapp");
