import { isSeq, type Document } from "yaml";
import { inspectConfig, type BotConfig, type ParseOptions } from "./config.js";
import { HarnessSwitchError, prepareSetupSwitch } from "./harness-switch.js";
import { publish } from "./manage.js";
import { readSecret, saveSecrets } from "./secrets.js";
import { publishFirst } from "./setup.js";
import type { TelegramReset } from "./store.js";
import { telegramId } from "./telegram-id.js";
import { requireFreshBot, requireNoSavedOwner, reserveTokens } from "./bots.js";

/** Parses comma/whitespace-separated positive safe-integer Telegram user IDs. */
export function parseTelegramUserIds(
  input: string,
  errorMessage = "Enter positive numeric Telegram user IDs.",
): number[] {
  const ids = input.split(/[,\s]+/).filter(Boolean);
  if (
    ids.some(
      (value) =>
        !/^[0-9]+$/.test(value) ||
        !Number.isSafeInteger(Number(value)) ||
        Number(value) < 1,
    )
  )
    throw new Error(errorMessage);
  return ids.map(Number);
}

/** Parses a JSON array of string arguments for a custom ACP executable. */
export function parseAcpArgs(
  input: string,
  errorMessage = "ACP arguments must be a JSON array of strings.",
): string[] {
  const parsed: unknown = JSON.parse(input);
  if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === "string"))
    throw new Error(errorMessage);
  return parsed;
}

/** Resolves a credential reference across staged secrets, saved store, and env. */
export function resolveSecretValue(
  dataDir: string,
  ref: string,
  pending: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return pending.get(ref) ?? readSecret(dataDir, ref) ?? env[ref]?.trim();
}

/**
 * Shared channel-identity, token-reservation, and WhatsApp-owner checks for an
 * edited bot across both TTY (`setup-root.ts`) and piped (`bots.ts`) setup.
 */
export function validateEditedBotChannel(params: {
  doc: Document;
  previous: BotConfig;
  bot: BotConfig;
  previousUsers: unknown;
  dataDir: string;
  value: (ref: string) => string | undefined;
  confirmedTelegramBotId?: string;
}) {
  const {
    doc,
    previous,
    bot,
    previousUsers,
    dataDir,
    value,
    confirmedTelegramBotId,
  } = params;
  let reset: TelegramReset | undefined;
  const token = bot.invalidTokenEnv ?? bot.channel?.tokenEnv;
  const oldToken = previous.invalidTokenEnv ?? previous.channel?.tokenEnv;
  if (bot.channel?.type !== previous.channel?.type) {
    if (previous.channel && previous.channel.type !== "console")
      requireFreshBot(previous, dataDir);
  } else if (
    previous.channel?.type === "telegram" &&
    token &&
    oldToken !== token
  ) {
    const target = telegramId(value(token));
    let oldId: string | undefined;
    try {
      oldId = oldToken ? telegramId(value(oldToken)) : undefined;
    } catch {
      // An unreadable credential also requires explicit confirmation.
    }
    if (!target || target !== oldId) {
      if (!target || target !== confirmedTelegramBotId)
        throw new Error(
          "Telegram bot identity differs or cannot be verified. Use interactive setup to confirm the replacement, or provide valid tokens for the same bot.",
        );
      reset = { target, previous: oldId };
    }
  }
  if (oldToken && token !== oldToken) reserveTokens(doc, previous, token);
  if (
    previous.channel?.type === "whatsapp_agent" &&
    bot.channel?.type === "whatsapp_agent"
  ) {
    if (oldToken !== token) {
      const key = oldToken && value(oldToken);
      if (!key || !token || key !== value(token)) requireFreshBot(bot, dataDir);
    }
    // Validation normalizes malformed allowlists to an empty list.
    if (
      previousUsers != null &&
      (!isSeq(previousUsers) || previousUsers.items.length > 0) &&
      !bot.channel.allowedUsers.length
    )
      requireNoSavedOwner(bot, dataDir);
  }
  return reset;
}

/**
 * Shared harness-switch preparation for both TTY and piped setup: validates
 * the switch, clears stale defaults if required, re-checks the row, and saves
 * outgoing defaults.
 */
export async function applyBotHarnessSwitch(params: {
  file: string;
  doc: Document;
  index: number;
  previous: BotConfig;
  bot: BotConfig;
  explicitChoices: boolean;
  bots: BotConfig[];
  dataDir: string;
  mcpPrivateHosts: readonly string[];
  reservedPaths: string[];
  options: ParseOptions & { env: NodeJS.ProcessEnv };
  pendingCount: number;
}) {
  const {
    file,
    doc,
    index,
    previous,
    bot,
    explicitChoices,
    bots,
    dataDir,
    mcpPrivateHosts,
    reservedPaths,
    options,
    pendingCount,
  } = params;
  if (pendingCount > 0)
    throw new HarnessSwitchError(
      "Save gateway or MCP credential changes separately before switching this bot's harness. Nothing was changed.",
    );
  const switchCommit = await prepareSetupSwitch({
    configFile: file,
    before: previous,
    after: bot,
    explicitChoices,
    bots,
    dataDir,
    mcpPrivateHosts,
    reservedPaths,
    env: options.env,
  });
  try {
    let next = doc.toString();
    if (switchCommit.defaultsCleared) {
      const path = ["bots", index, "agent"];
      doc.deleteIn([...path, "model"]);
      doc.deleteIn([...path, "effort"]);
      next = doc.toString();
      const rechecked = inspectConfig(next, options);
      if (rechecked.errors[index]?.length)
        throw new Error(rechecked.errors[index].join("\n"));
    }
    switchCommit.saveOutgoing();
    return { switchCommit, next };
  } catch (error) {
    switchCommit.release();
    throw error;
  }
}

/**
 * Atomically publishes staged secrets alongside a new or updated config file.
 * Returns the backup path when updating an existing file.
 */
export function publishSetupConfig(params: {
  file: string;
  dataDir: string;
  original: string | undefined;
  next: string;
  secrets: ReadonlyMap<string, string>;
  quiet?: boolean;
}) {
  const { file, dataDir, original, next, secrets, quiet } = params;
  const commit = (replace: () => void) =>
    saveSecrets(dataDir, secrets, replace);
  if (original === undefined) {
    publishFirst(file, next, commit);
    return undefined;
  }
  return publish(
    file,
    original,
    next,
    commit,
    quiet === undefined ? true : !quiet,
  );
}
