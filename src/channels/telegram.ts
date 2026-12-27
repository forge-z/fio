import {
  ATTACHMENT_URL_DEFAULTS,
  ChannelNotSent,
  ChannelOffline,
  GatewayHealth,
  limitedBody,
  mediaBytes,
  sleep as defaultSleep,
  type Channel,
  type ChannelSendResult,
  type GatewayReadiness,
  type InboundMessage,
  type InlineKeyboard,
  type Logger,
  type OutboundMedia,
} from "./channel.js";
import { formatMarkdown, splitFormatted } from "./telegram-format.js";
import { isEmoji, reactionText, ReactionTargets } from "./reactions.js";
import { fileScope, saveDownload } from "../files/workspace.js";
import type { TelegramChannelConfig, TelegramMenuMode } from "../config.js";
import { telegramMenuCommands } from "../relay/commands.js";
import { telegramResetKey, type Store } from "../store.js";
import { telegramId } from "../telegram-id.js";

/**
 * Minimal Telegram channel on the raw Bot API: `getUpdates` long polling
 * with the offset kept in SQLite, an allowlist of user ids, Markdown replies
 * sent as text plus entities and split at 4096, `sendChatAction typing`, and
 * media saved as scoped workspace attachments. Model, effort and private
 * approvals use inline keyboards; approvals also accept numbered replies.
 */

export const TELEGRAM_TEXT_LIMIT = 4096;

const CAPTION_LIMIT = 1024;
const API = "https://api.telegram.org";
const FILE_CAP = 10 * 1024 * 1024;
const ZIP_CAP = 5 * 1024 * 1024;
const REFUSED_CAP = 1_000;
const UNSUPPORTED =
  "I can read text, photos and voice messages, documents, audio and video here. This message type is not supported.";

export interface TelegramFile {
  id: string;
  kind: "image" | "audio" | "document" | "video" | "animation" | "video_note";
  name?: string;
  size?: number;
  mimeType?: string;
}

export type ParsedUpdate =
  | { kind: "message"; message: InboundMessage; file?: TelegramFile }
  | { kind: "refused"; senderId: number }
  | { kind: "ignored" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function botId(author: unknown) {
  return isRecord(author) && author.is_bot === true && positiveId(author.id)
    ? String(author.id)
    : undefined;
}

function inTopic(message: Record<string, unknown>) {
  return (
    message.is_topic_message === true || message.message_thread_id !== undefined
  );
}

const QUOTE_LIMIT = 500;
const CRON_PROMPT_HEADER = "Fio · /crons\n";

function indirect(message: Record<string, unknown>) {
  return !!(
    message.forward_origin ||
    message.forward_date ||
    message.forward_from ||
    message.forward_from_chat ||
    message.forward_sender_name ||
    message.is_automatic_forward ||
    message.sender_chat ||
    message.via_bot
  );
}

/** Inspect one embedded private parent only. Never fall back from an invalid
 * selection to the entire message. Telegram offsets and JS indices are UTF-16. */
function replyContext(
  message: Record<string, unknown>,
  owner: number,
  receivingBotId?: string,
): InboundMessage["replyContext"] {
  const reply = message.reply_to_message;
  if (
    !isRecord(reply) ||
    !isRecord(reply.chat) ||
    reply.chat.type !== "private" ||
    reply.chat.id !== owner ||
    !positiveId(reply.message_id) ||
    reply.message_id === message.message_id ||
    reply.message_thread_id !== message.message_thread_id ||
    (inTopic(reply) && !positiveId(reply.message_thread_id)) ||
    reply.message_id === message.message_thread_id ||
    reply.forum_topic_created !== undefined ||
    !positiveId(message.date) ||
    !positiveId(reply.date) ||
    reply.date > message.date ||
    message.external_reply !== undefined ||
    reply.external_reply !== undefined ||
    reply.has_protected_content ||
    indirect(reply) ||
    indirect(message) ||
    !isRecord(reply.from)
  )
    return;
  const bot = botId(reply.from);
  if (
    bot
      ? bot !== receivingBotId
      : reply.from.is_bot !== false || reply.from.id !== owner
  )
    return;
  const body = reply.text ?? reply.caption;
  if (
    typeof body !== "string" ||
    body.length > TELEGRAM_TEXT_LIMIT ||
    !body.trim() ||
    /[\uD800-\uDFFF]/u.test(body)
  )
    return;
  // Classify the complete parent before a partial quote can hide a private control.
  if (
    /^\s*(?:Fio private decisions:|\/memory(?:@[\w.]+)?\s+decision(?:\s|$))/i.test(
      body,
    )
  )
    return;
  const quote = message.quote;
  let selected = body;
  if (quote !== undefined) {
    if (
      !isRecord(quote) ||
      typeof quote.text !== "string" ||
      !quote.text.trim() ||
      typeof quote.position !== "number" ||
      !Number.isSafeInteger(quote.position) ||
      quote.position < 0 ||
      !body.startsWith(quote.text, quote.position) ||
      /[\uD800-\uDFFF]/u.test(quote.text)
    )
      return;
    selected = quote.text;
  }
  const points = Array.from(selected);
  const text =
    points.length > QUOTE_LIMIT
      ? points.slice(0, QUOTE_LIMIT).join("") + "…"
      : selected;
  return {
    author: bot ? "bot" : "user",
    ...(bot && { botId: bot }),
    ...(quote === undefined ? { text } : { quote: text }),
  };
}

/** A callback's sender is the person clicking, not the bot that sent the menu. */
export function parseUpdate(
  update: unknown,
  allowedUserIds: readonly number[],
  receivingBotId?: string,
): ParsedUpdate {
  if (!isRecord(update)) return { kind: "ignored" };
  const query = isRecord(update.callback_query)
    ? update.callback_query
    : undefined;
  const message = (query ?? update).message;
  if (!isRecord(message)) return { kind: "ignored" };
  const from = (query ?? message).from;
  const chat = isRecord(message.chat) ? message.chat : undefined;
  if (!isRecord(from) || !chat || from.is_bot === true)
    return { kind: "ignored" };
  const thread = message.message_thread_id;
  if (
    !positiveId(from.id) ||
    !positiveId(message.message_id) ||
    (inTopic(message) && !positiveId(thread)) ||
    !(
      (chat.type === "private" && chat.id === from.id) ||
      ((chat.type === "group" || chat.type === "supergroup") &&
        typeof chat.id === "number" &&
        Number.isSafeInteger(chat.id) &&
        chat.id < 0)
    )
  )
    return { kind: "ignored" };
  if (query && (chat.type !== "private" || chat.id !== from.id))
    return { kind: "ignored" };
  if (!allowedUserIds.includes(from.id))
    return { kind: "refused", senderId: from.id };
  const base: InboundMessage = {
    channel: "telegram",
    ...(positiveId(thread) && { threadId: thread }),
    ...(typeof message.media_group_id === "string" &&
      message.media_group_id && { mediaGroupId: message.media_group_id }),
    chatId: String(chat.id),
    senderId: String(from.id),
    messageId: String(message.message_id),
    text:
      typeof message.text === "string"
        ? message.text
        : typeof message.caption === "string"
          ? message.caption
          : "",
  };
  if (query) {
    if (typeof query.id !== "string" || typeof query.data !== "string")
      return { kind: "ignored" };
    if (/^(?:cron|harness|menu|ask):/.test(query.data)) {
      const author = botId(message.from);
      if (
        !author ||
        !positiveId(chat.id) ||
        !positiveId(message.message_id) ||
        !positiveId(message.date) ||
        inTopic(message)
      )
        return { kind: "ignored" };
      base.telegramCallbackBotId = author;
    }
    return {
      kind: "message",
      message: { ...base, text: "", callbackData: query.data },
    };
  }
  if (indirect(message)) base.forwarded = true;
  const entities =
    typeof message.text === "string"
      ? message.entities
      : message.caption_entities;
  if (
    Array.isArray(entities) &&
    entities.some(
      (entity) =>
        isRecord(entity) &&
        (entity.type === "blockquote" ||
          entity.type === "expandable_blockquote"),
    )
  )
    base.hasBlockquote = true;
  const reply = message.reply_to_message;
  const crons = /^\/crons(?:@|\s|$)/i.test(base.text.trim());
  if (reply !== undefined || crons) {
    // Genuine group messages still follow the ordinary relay path.
    const group =
      (chat.type === "group" || chat.type === "supergroup") &&
      typeof chat.id === "number" &&
      Number.isSafeInteger(chat.id) &&
      chat.id < 0;
    if (!group) {
      if (
        chat.type !== "private" ||
        !positiveId(chat.id) ||
        chat.id !== from.id ||
        !positiveId(message.message_id) ||
        (crons && inTopic(message))
      )
        return { kind: "ignored" };
      if (reply !== undefined) {
        if (
          !isRecord(reply) ||
          !positiveId(reply.message_id) ||
          message.message_thread_id !== reply.message_thread_id
        )
          return { kind: "ignored" };
        if (
          reply.chat !== undefined &&
          (!isRecord(reply.chat) ||
            reply.chat.id !== chat.id ||
            (reply.chat.type !== undefined && reply.chat.type !== "private"))
        )
          return { kind: "ignored" };
        // A private topic may carry normal replies, but cannot supply
        // proof of authorship for a chat-wide reminder prompt.
        const author =
          inTopic(message) ||
          inTopic(reply) ||
          indirect(reply) ||
          indirect(message) ||
          message.external_reply !== undefined ||
          reply.external_reply !== undefined
            ? undefined
            : botId(reply.from);
        base.telegramReply = {
          messageId: String(reply.message_id),
          // Only the local cron prompt header is needed to block stale cards.
          // Never carry an unselected parent in the routing metadata.
          ...(typeof reply.text === "string" &&
            reply.text.startsWith(CRON_PROMPT_HEADER) && {
              quotedText: CRON_PROMPT_HEADER,
            }),
          ...(author && { botId: author }),
          text:
            typeof message.text === "string" &&
            message.caption === undefined &&
            !message.photo &&
            !message.voice &&
            !message.document &&
            !message.video &&
            !message.audio &&
            !message.sticker,
        };
      }
    }
  }
  if (
    chat.type === "private" &&
    (reply !== undefined ||
      message.quote !== undefined ||
      message.external_reply !== undefined)
  )
    base.replyContext = replyContext(message, from.id, receivingBotId) ?? {
      author: "unknown",
    };
  if (Array.isArray(message.photo) && message.photo.length) {
    const sizes = message.photo
      .filter(isRecord)
      .filter((item) => typeof item.file_id === "string" && item.file_id);
    if (!sizes.length) return { kind: "ignored" };
    const largest = sizes.reduce((best, size) =>
      Number(size.width ?? 0) * Number(size.height ?? 0) >
      Number(best.width ?? 0) * Number(best.height ?? 0)
        ? size
        : best,
    );
    if (typeof largest.file_id === "string")
      return {
        kind: "message",
        message: base,
        file: {
          id: largest.file_id,
          kind: "image",
          ...(typeof largest.file_size === "number"
            ? { size: largest.file_size }
            : {}),
        },
      };
  }
  if (isRecord(message.voice) && typeof message.voice.file_id === "string")
    return {
      kind: "message",
      message: base,
      file: {
        id: message.voice.file_id,
        kind: "audio",
        ...(typeof message.voice.file_size === "number"
          ? { size: message.voice.file_size }
          : {}),
        mimeType:
          typeof message.voice.mime_type === "string"
            ? message.voice.mime_type
            : "audio/ogg",
      },
    };
  // Document metadata and bounded voice handling adapted from pi-bot
  // src/telegram.ts (MIT, Copyright 2026 ForgeZ).
  for (const kind of [
    "animation",
    "document",
    "audio",
    "video",
    "video_note",
  ] as const) {
    const item = message[kind];
    if (isRecord(item) && typeof item.file_id === "string" && item.file_id) {
      return {
        kind: "message",
        message: base,
        file: {
          id: item.file_id,
          kind,
          name:
            typeof item.file_name === "string"
              ? item.file_name
              : kind +
                (kind === "audio"
                  ? ".mp3"
                  : kind === "document"
                    ? ".bin"
                    : ".mp4"),
          ...(typeof item.file_size === "number" && { size: item.file_size }),
          ...(typeof item.mime_type === "string" && {
            mimeType: item.mime_type,
          }),
        },
      };
    }
  }
  if (typeof message.text === "string")
    return { kind: "message", message: base };
  return {
    kind: "message",
    message: { ...base, text: UNSUPPORTED, unsupported: true },
  };
}

class TelegramError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
    readonly retryAfterMs?: number,
  ) {
    super(`HTTP ${status}: ${description.slice(0, 160)}`);
  }
}

/** The request never left: DNS or a refused connection. */
function notConnected(error: unknown) {
  const code = (error as { cause?: { code?: string } })?.cause?.code;
  return (
    code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN"
  );
}

type Incoming = Extract<ParsedUpdate, { kind: "message" }>;

export interface TelegramOptions {
  workspace?: string;
  transcribe?: (bytes: Buffer, mimeType: string) => Promise<string>;
  botName: string;
  token: string;
  /** Name of the variable the token came from, for messages. */
  tokenEnv?: string;
  allowedUserIds: number[];
  menu?: TelegramMenuMode;
  zipPolicy?: TelegramChannelConfig["zipPolicy"];
  skillsEnabled?: boolean;
  /** Holds the update offset (`kv` table). */
  store: Store;
  fetchImpl?: typeof fetch;
  log?: Logger;
  /** Long-poll hold, seconds. */
  pollSeconds?: number;
  /** Tests drive `pollOnce` themselves. */
  autoPoll?: boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class TelegramChannel implements Channel {
  readonly id = "telegram" as const;
  stoppedReason?: string;
  private readonly health = new GatewayHealth();
  private readonly fetchImpl: typeof fetch;
  private readonly log: Logger;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly abort = new AbortController();
  private onMessage: (message: InboundMessage) => Promise<void> =
    async () => {};
  private loop?: Promise<void>;
  private closed = false;
  private failures = 0;
  private pausedUntil = 0;
  private workspace?: string;
  private nextOffset = 0;
  private botIdSynced = false;
  private dispatching = 0;
  private replayAlbums = false;
  private albums = new Map<
    string,
    { items: Incoming[]; timer: ReturnType<typeof setTimeout> }
  >();
  private refused = new Set<number>();
  private readonly reactionTargets = new ReactionTargets();
  private life?: ReturnType<typeof setInterval>;

  readonly telegramFiles = true;
  readonly telegramBotId?: string;

  constructor(private readonly options: TelegramOptions) {
    this.telegramBotId = telegramId(options.token);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? console;
    this.sleep = options.sleep ?? defaultSleep;
  }

  private get offsetKey() {
    return `telegram:offset:${this.options.botName}`;
  }

  async start(
    onMessage: (message: InboundMessage) => Promise<void>,
    workspace = this.options.workspace,
    onReadiness?: (state: GatewayReadiness) => void,
  ) {
    this.workspace = workspace;
    this.onMessage = onMessage;
    this.health.onChange = onReadiness;
    this.health.set("degraded", "waiting for first successful poll");
    if (!this.options.token) {
      this.halt(
        `no bot token. Set ${this.options.tokenEnv ?? "the variable named by token_env"} to the token from @BotFather, then restart.`,
        "missing token",
      );
      return;
    }
    if (!this.options.allowedUserIds.length)
      this.log.warn(
        "Telegram: allowed_user_ids is empty, so every message is refused. Send the bot a message, copy your user id from this log, and add it.",
      );
    await this.syncCommands();
    if (this.options.autoPoll !== false) this.loop = this.run();
  }

  /**
   * Telegram keeps menus on its side, even after a bot token is reused.
   * Each managed scope is read and only rewritten when it differs. Menus
   * Fio does not manage (a language variant, or a per-chat menu left by
   * pi-bot) would hide the real one, so they are deleted when present.
   */
  private async syncCommands() {
    const entries = telegramMenuCommands(
      this.options.menu,
      this.options.skillsEnabled,
    );
    const menu = (group: boolean) =>
      entries
        .filter((item) => !group || item.group)
        .map(({ command, description }) => ({ command, description }));
    const scopes: [Record<string, unknown>, ReturnType<typeof menu>?][] = [
      [{ type: "default" }, menu(false)],
      [{ type: "all_private_chats" }, menu(false)],
      [{ type: "all_group_chats" }, menu(true)],
      ...this.options.allowedUserIds.map(
        (id) => [{ type: "chat", chat_id: id }] as [Record<string, unknown>],
      ),
    ];
    const call = (method: string, body: Record<string, unknown>) =>
      this.call(method, body, 5000, this.abort.signal);
    // pi-bot also registered "pt" menus.
    const targets = scopes.flatMap(([scope, commands]) => [
      { target: { scope }, commands },
      { target: { scope, language_code: "pt" } },
    ]);
    await Promise.all(
      targets.map(async ({ target, commands }) => {
        try {
          // A failed read is unknown, not stale: still write managed menus.
          const current = await call("getMyCommands", target).catch(
            () => undefined,
          );
          const listed = Array.isArray(current)
            ? current.map((item: Record<string, unknown>) => ({
                command: item.command,
                description: item.description,
              }))
            : undefined;
          if (!commands) {
            if (listed?.length) await call("deleteMyCommands", target);
          } else if (JSON.stringify(listed) !== JSON.stringify(commands))
            await call("setMyCommands", { ...target, commands });
        } catch {
          if (commands)
            this.log.warn(
              `Telegram: could not update the ${String(target.scope.type)} command menu; polling will continue.`,
            );
        }
      }),
    );
  }

  async stop() {
    this.closed = true;
    if (!this.stoppedReason) this.health.set("stopped", "shutdown");
    for (const album of this.albums.values()) clearTimeout(album.timer);
    this.albums.clear();
    this.abort.abort();
    if (this.life) clearInterval(this.life);
    this.life = undefined;
    await this.loop?.catch(() => {});
  }

  private async run() {
    while (!this.closed && !this.stoppedReason) {
      const next = await this.pollOnce().catch((error: unknown) => {
        if (this.closed || this.stoppedReason) return "stop" as const;
        this.health.set("degraded", "poll loop error");
        this.log.error(
          `Telegram: poll loop error (${error instanceof Error ? error.message : "unknown"}).`,
        );
        return 5000;
      });
      if (next === "stop") break;
      if (next > 0) await this.sleep(next, this.abort.signal);
    }
  }

  /** One `getUpdates` and its batch. The new offset is saved before the next poll acknowledges it. */
  async pollOnce(): Promise<number | "stop"> {
    if (this.closed || this.stoppedReason) return "stop";
    const { store, botName } = this.options;
    const botId = this.botIdSynced ? undefined : this.telegramBotId;
    const previous = botId && store.getKv(`telegram:bot-id:${botName}`);
    const reset =
      !!botId &&
      ((!!previous && previous !== botId) ||
        store.getKv(telegramResetKey(botName)) === botId);
    const checkpoint = reset ? "0" : store.getKv(this.offsetKey);
    const stored = Number(checkpoint ?? 0);
    const timeout = this.options.pollSeconds ?? 25;
    let updates: unknown;
    try {
      updates = await this.call(
        "getUpdates",
        {
          offset: stored,
          timeout,
          allowed_updates: ["message", "callback_query", "message_reaction"],
        },
        (timeout + 15) * 1000,
        this.abort.signal,
      );
    } catch (error) {
      if (this.closed || this.stoppedReason) return "stop";
      return this.pollFailure(error);
    }
    if (this.closed || this.stoppedReason) return "stop";
    if (!Array.isArray(updates)) {
      this.health.set("degraded", "invalid poll response");
      return this.pollBackoff();
    }
    // An idle, brand-new bot has no history to claim. Wait for its first
    // update, but always finalize a confirmed reset, even on an empty poll.
    if (botId && (checkpoint !== undefined || previous || updates.length)) {
      store.syncTelegramBot(botName, botId, reset);
      this.botIdSynced = true;
      if (reset)
        this.log.warn(
          previous && previous !== botId
            ? `Telegram: bot ID changed (${previous} -> ${botId}); polling offset reset.`
            : `Telegram: confirmed polling offset reset for bot ${botId}.`,
        );
    }
    this.failures = 0;
    if (!updates.length) {
      this.health.set("ready", "poll succeeded");
      return 0;
    }
    // Drain sibling albums before replaying the unacknowledged batch.
    if (this.replayAlbums) {
      if (this.albums.size || this.dispatching) return 250;
      this.nextOffset = stored;
      this.replayAlbums = false;
    }
    this.nextOffset = Math.max(stored, this.nextOffset);
    let offset = this.nextOffset;
    let retry = false;
    for (const update of updates) {
      const id =
        isRecord(update) && typeof update.update_id === "number"
          ? update.update_id
          : undefined;
      if (id !== undefined && id < this.nextOffset) continue;
      const delivered = await this.handle(update);
      if (this.closed || this.stoppedReason) return "stop";
      if (delivered === false) {
        retry = true;
        break;
      }
      if (id !== undefined) offset = Math.max(offset, id + 1);
    }
    this.nextOffset = offset;
    this.commitOffset();
    if (retry) this.health.set("degraded", "inbound delivery will retry");
    else this.health.set("ready", "poll succeeded");
    return retry || this.albums.size || this.dispatching ? 250 : 0;
  }

  // A higher getUpdates offset acknowledges the entire batch. Keep polling
  // from the previous checkpoint until every buffered album is handed off.
  private commitOffset() {
    if (
      !this.closed &&
      !this.replayAlbums &&
      !this.albums.size &&
      !this.dispatching
    )
      this.options.store.setKv(this.offsetKey, String(this.nextOffset));
  }

  private pollFailure(error: unknown): number | "stop" {
    if (error instanceof TelegramError) {
      if (error.status === 401 || error.status === 404) {
        this.halt(
          `the bot token was rejected (${error.message}). Check ${this.options.tokenEnv ?? "the variable named by token_env"} (from @BotFather), then restart. Nothing is retried until then.`,
          "token rejected",
        );
        return "stop";
      }
      if (error.status === 409) {
        this.health.set("degraded", "poll conflict (HTTP 409)");
        this.log.error(
          "Telegram: another client is polling this bot, or a webhook is set (HTTP 409). Stop the other instance or delete the webhook. Retrying in 30 s.",
        );
        return 30_000;
      }
      if (error.status === 429) {
        this.health.set("degraded", "poll rate limited (HTTP 429)");
        return error.retryAfterMs ?? 10_000;
      }
    }
    this.health.set("degraded", "poll failed");
    const wait = this.pollBackoff();
    if (this.failures === 1 || this.failures % 20 === 0)
      this.log.warn(
        `Telegram: poll failed (${error instanceof Error ? error.message : "error"}); retrying.`,
      );
    return wait;
  }

  private pollBackoff() {
    return Math.min(60_000, 2000 * 2 ** Math.min(this.failures++, 5));
  }

  private async handle(update: unknown) {
    if (isRecord(update) && update.message_reaction !== undefined) {
      const message = this.parseReaction(
        update.update_id,
        update.message_reaction,
      );
      if (message) return this.deliver([{ kind: "message", message }]);
      return;
    }
    const query = isRecord(update) && update.callback_query;
    if (isRecord(query) && typeof query.id === "string")
      void this.call(
        "answerCallbackQuery",
        { callback_query_id: query.id },
        5000,
        this.abort.signal,
      ).catch(() => undefined);
    const parsed = parseUpdate(
      update,
      this.options.allowedUserIds,
      this.telegramBotId,
    );
    if (parsed.kind === "ignored") return;
    if (parsed.kind === "refused") {
      if (!this.refused.delete(parsed.senderId))
        this.log.info(
          `Telegram: refused a message from user id ${parsed.senderId}. Add it to allowed_user_ids to allow it.`,
        );
      this.refused.add(parsed.senderId);
      if (this.refused.size > REFUSED_CAP)
        this.refused.delete(this.refused.values().next().value!);
      return;
    }
    const message = parsed.message;
    if (
      message.telegramCallbackBotId &&
      message.telegramCallbackBotId !== this.telegramBotId
    )
      return;
    if (parsed.file && message.mediaGroupId && !this.closed) {
      const key = JSON.stringify([
        message.chatId,
        message.senderId,
        message.threadId,
        message.mediaGroupId,
      ]);
      const pending = this.albums.get(key);
      if (pending) clearTimeout(pending.timer);
      const items = pending?.items ?? [];
      if (!items.some((item) => item.message.messageId === message.messageId))
        items.push(parsed);
      const timer = setTimeout(() => {
        this.albums.delete(key);
        this.dispatching++;
        void this.deliver(items)
          .then(
            (delivered) => {
              if (!delivered) this.replayAlbums = true;
            },
            () => {
              this.replayAlbums = true;
              this.log.error("Telegram: album dispatch failed.");
            },
          )
          .finally(() => {
            this.dispatching--;
          })
          .then(() => this.commitOffset())
          .catch(() => {
            this.replayAlbums = true;
            this.log.error("Telegram: album dispatch failed.");
          });
      }, 400);
      this.albums.set(key, { items, timer });
      return;
    }
    return this.deliver([parsed]);
  }

  private parseReaction(
    updateId: unknown,
    value: unknown,
  ): InboundMessage | undefined {
    if (
      !positiveId(updateId) ||
      !isRecord(value) ||
      !positiveId(value.message_id)
    )
      return;
    const { user, chat, old_reaction, new_reaction } = value;
    if (
      !isRecord(user) ||
      value.actor_chat !== undefined ||
      !positiveId(user.id) ||
      user.is_bot === true ||
      !this.options.allowedUserIds.includes(user.id) ||
      !isRecord(chat) ||
      !(
        (chat.type === "private" && chat.id === user.id) ||
        ((chat.type === "group" || chat.type === "supergroup") &&
          typeof chat.id === "number" &&
          Number.isSafeInteger(chat.id) &&
          chat.id < 0)
      ) ||
      !Array.isArray(old_reaction) ||
      !Array.isArray(new_reaction)
    )
      return;
    const chatId = String(chat.id);
    const target = this.reactionTargets.find(chatId, String(value.message_id));
    if (!target) return;
    const emoji = (items: unknown[]) =>
      items.flatMap((item) =>
        isRecord(item) &&
        item.type === "emoji" &&
        typeof item.emoji === "string" &&
        isEmoji(item.emoji)
          ? [item.emoji]
          : [],
      );
    const previous = new Set(emoji(old_reaction));
    const added = [...new Set(emoji(new_reaction))].filter(
      (item) => !previous.has(item),
    );
    if (!added.length) return;
    return {
      channel: "telegram",
      chatId,
      senderId: String(user.id),
      messageId: `reaction:${updateId}`,
      threadId: target.threadId,
      reaction: { emoji: added, snippet: target.snippet },
      text: reactionText(added),
    };
  }

  private guardedZip(file?: TelegramFile) {
    const policy = this.options.zipPolicy;
    return (
      (policy === "private" || policy === "deny") &&
      file?.kind === "document" &&
      (/\.zip\s*$/i.test(file.name ?? "") ||
        /^application\/(?:zip|x-zip(?:-compressed)?)(?:\s*;|$)/i.test(
          file.mimeType ?? "",
        ))
    );
  }

  private async attach({ message, file }: Incoming): Promise<InboundMessage> {
    if (!file) return message;
    const zip = this.guardedZip(file);
    const voice = file.kind === "audio" && file.name === undefined;
    const mimeType =
      file.mimeType ??
      (voice
        ? "audio/ogg"
        : file.kind === "image"
          ? "image/jpeg"
          : "application/octet-stream");
    try {
      const { botName, transcribe } = this.options;
      const workspace = this.workspace;
      if (!workspace && !voice && file.kind !== "image")
        throw new Error("Missing workspace");
      const bytes = await this.download(file, zip ? ZIP_CAP : FILE_CAP);
      // Check the container signature only. Never open or unpack the archive.
      if (
        zip &&
        ((file.size !== undefined && bytes.length !== file.size) ||
          bytes.length < 4 ||
          ![0x04034b50, 0x06054b50].includes(bytes.readUInt32LE()))
      )
        throw new Error("Invalid ZIP document");
      if (!workspace) {
        const data = bytes.toString("base64");
        return voice
          ? { ...message, audio: { data, mimeType } }
          : { ...message, image: { data, mimeType } };
      }
      const scope = fileScope(
        workspace,
        botName,
        message.chatId,
        message.threadId,
      );
      const path = saveDownload(
        scope,
        zip
          ? "archive.zip"
          : (file.name ?? (voice ? "voice.ogg" : "photo.jpg")),
        bytes,
      );
      let text = message.text;
      if (voice && transcribe) {
        try {
          const transcript = await transcribe(bytes, mimeType);
          text = [text, "[voice transcript]", transcript]
            .filter(Boolean)
            .join("\n");
        } catch {
          text = [text, "(voice transcription unavailable)"]
            .filter(Boolean)
            .join("\n");
        }
      }
      return {
        ...message,
        text,
        attachments: [
          {
            path,
            kind: zip ? "zip" : voice ? "voice" : file.kind,
            mimeType,
            size: bytes.length,
          },
        ],
      };
    } catch {
      if (zip)
        return {
          ...message,
          unsupported: true,
          text: "ZIP download or signature check failed. Send a ZIP document up to 5 MiB.",
        };
      this.log.warn("Telegram: attachment download failed.");
      const kind = voice
        ? "voice message"
        : file.kind === "image"
          ? "photo"
          : file.kind;
      return {
        ...message,
        text: [message.text, `(the attached ${kind} could not be downloaded)`]
          .filter(Boolean)
          .join("\n"),
      };
    }
  }

  private async deliver(items: Incoming[]) {
    // Replayed updates can be grouped differently after a timeout or restart.
    // Exclude each previously admitted part before choosing the representative.
    if (items[0]!.message.mediaGroupId) {
      items = items.filter(
        ({ message }) =>
          !this.options.store.hasInbound(
            this.options.botName,
            message.chatId,
            message.messageId,
            this.telegramBotId,
          ),
      );
      if (!items.length) return true;
    }
    const first = items[0]!;
    const rejectZip =
      items.some(({ file }) => this.guardedZip(file)) &&
      (this.options.zipPolicy !== "private" ||
        !!first.message.mediaGroupId ||
        !this.telegramBotId ||
        this.options.allowedUserIds.length !== 1 ||
        first.message.chatId !== first.message.senderId ||
        first.message.forwarded ||
        !/\.zip$/i.test(first.file?.name ?? ""));
    const message = rejectZip
      ? {
          ...first.message,
          unsupported: true,
          text: "This ZIP document is not allowed here.",
        }
      : await this.attach(first);
    if (message.mediaGroupId)
      message.albumMessageIds = items.map((item) => item.message.messageId);
    for (const item of rejectZip ? [] : items.slice(1)) {
      if (this.closed) return;
      const next = await this.attach(item);
      message.text = [message.text, next.text].filter(Boolean).join("\n");
      if (next.attachments)
        (message.attachments ??= []).push(...next.attachments);
    }
    if (this.closed) return;
    try {
      await this.onMessage(message);
      return true;
    } catch (error) {
      this.log.error(
        `Telegram: inbound failed (${error instanceof Error ? error.message : "unknown"}).`,
      );
      return false;
    }
  }

  private async download(file: TelegramFile, cap: number) {
    if (
      file.size !== undefined &&
      (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > cap)
    )
      throw new Error("invalid file size");
    const info = (await this.call("getFile", { file_id: file.id })) as {
      file_path?: string;
      file_size?: number;
    };
    if (
      typeof info?.file_path !== "string" ||
      !info.file_path
        .split("/")
        .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))
    )
      throw new Error("invalid file path");
    if (
      info.file_size !== undefined &&
      (!Number.isSafeInteger(info.file_size) ||
        info.file_size < 0 ||
        info.file_size > cap)
    )
      throw new Error("invalid file size");
    const response = await this.fetchImpl(
      `${API}/file/bot${this.options.token}/${info.file_path}`,
      {
        redirect: "error",
        signal: AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(60_000),
        ]),
      },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return limitedBody(response, cap);
  }

  async sendText(
    chatId: string,
    text: string,
    context?: {
      replyTo?: string;
      threadId?: number;
      literal?: boolean;
      trackReaction?: false;
    },
  ): Promise<ChannelSendResult> {
    this.ready();
    const body = text.trimEnd();
    if (!body.trim()) throw new ChannelNotSent("Nothing was sent.");
    const replyTo =
      context?.replyTo && /^\d+$/.test(context.replyTo)
        ? Number(context.replyTo)
        : undefined;
    let first: string | undefined;
    let formatted = context?.literal
      ? { text: body, entities: [] }
      : formatMarkdown(body);
    // Text that formats to nothing (an empty fence) is sent as written.
    if (!formatted.text.trim()) formatted = { text: body, entities: [] };
    const parts = splitFormatted(formatted, TELEGRAM_TEXT_LIMIT);
    if (!parts.length) throw new ChannelNotSent("Nothing was sent.");
    for (let index = 0; index < parts.length; index++) {
      const { text: part, entities } = parts[index]!;
      const payload = {
        chat_id: chatId,
        message_thread_id: context?.threadId,
        text: part,
        ...(entities.length && { entities }),
        // Only the first part answers the message.
        ...(index === 0 && replyTo !== undefined
          ? {
              reply_parameters: {
                message_id: replyTo,
                allow_sending_without_reply: true,
              },
            }
          : {}),
      };
      try {
        let sent: { message_id?: number };
        try {
          sent = (await this.call("sendMessage", payload)) as typeof sent;
        } catch (error) {
          // A refused entity was not delivered. Resend that part once, plain.
          if (
            !entities.length ||
            !(error instanceof TelegramError) ||
            error.status !== 400 ||
            !/entit|can['’]t parse|url/i.test(error.description)
          )
            throw error;
          this.log.warn(
            "Telegram: formatting was refused; sending that part as plain text.",
          );
          sent = (await this.call("sendMessage", {
            ...payload,
            entities: undefined,
          })) as typeof sent;
        }
        // The first ID is a receipt for the whole report only if every
        // part was acknowledged. A later ID cannot replace a missing one.
        if (!positiveId(sent?.message_id)) first = undefined;
        else {
          const id = String(sent.message_id);
          if (index === 0) first = id;
          if (context?.trackReaction !== false)
            this.reactionTargets.remember(chatId, id, part, context?.threadId);
        }
      } catch (error) {
        throw this.sendFailure(error, index > 0);
      }
    }
    return { messageId: first };
  }

  async sendReaction(chatId: string, messageId: string, emoji: string) {
    this.ready();
    const id = Number(messageId);
    if (!/^\d+$/.test(messageId) || !positiveId(id))
      throw new ChannelNotSent("Invalid Telegram message id.");
    try {
      await this.call(
        "setMessageReaction",
        {
          chat_id: chatId,
          message_id: id,
          reaction: [{ type: "emoji", emoji }],
        },
        5000,
        this.abort.signal,
      );
    } catch (error) {
      throw this.sendFailure(error, false);
    }
  }

  async closeMenu(chatId: string, messageId: string) {
    this.ready();
    await this.call(
      "deleteMessage",
      { chat_id: chatId, message_id: Number(messageId) },
      5000,
    );
  }

  async showMenu(
    chatId: string,
    text: string,
    rows: InlineKeyboard,
    messageId?: string,
    threadId?: number,
    context?: { markdown?: boolean; silent?: boolean },
  ) {
    this.ready();
    const formatted = context?.markdown ? formatMarkdown(text) : undefined;
    try {
      const sent = (await this.call(
        messageId ? "editMessageText" : "sendMessage",
        {
          chat_id: chatId,
          ...(messageId
            ? { message_id: Number(messageId) }
            : { message_thread_id: threadId }),
          text: formatted?.text || text,
          ...(formatted?.entities.length && { entities: formatted.entities }),
          ...(context?.silent &&
            !messageId && {
              disable_notification: true,
              link_preview_options: { is_disabled: true },
            }),
          reply_markup: { inline_keyboard: rows },
        },
      )) as { message_id: number };
      return messageId ?? String(sent.message_id);
    } catch (error) {
      throw this.sendFailure(error, false);
    }
  }

  async sendMedia(
    chatId: string,
    media: OutboundMedia,
    context?: { threadId?: number },
  ): Promise<ChannelSendResult> {
    this.ready();
    let bytes: Buffer;
    try {
      bytes = await mediaBytes(media, this.fetchImpl, ATTACHMENT_URL_DEFAULTS);
    } catch (error) {
      throw new ChannelNotSent(
        error instanceof Error ? error.message : "Nothing was sent.",
        { cause: error },
      );
    }
    // Multipart targets adapted from pi-bot src/outbound.ts and
    // src/telegram-api.ts (MIT, Copyright 2026 ForgeZ, see LICENSE).
    const target = {
      photo: ["sendPhoto", "photo"],
      document: ["sendDocument", "document"],
      audio: ["sendAudio", "audio"],
      voice: ["sendVoice", "voice"],
    }[media.kind];
    const form = new FormData();
    form.set("chat_id", chatId);
    if (context?.threadId !== undefined) {
      if (!positiveId(context.threadId))
        throw new ChannelNotSent("Invalid Telegram topic.");
      form.set("message_thread_id", String(context.threadId));
    }
    const caption = media.caption?.trim().slice(0, CAPTION_LIMIT);
    if (caption) form.set("caption", caption);
    form.set(
      target[1]!,
      new Blob([new Uint8Array(bytes)], {
        type: media.mimeType ?? "application/octet-stream",
      }),
      media.filename ?? "file",
    );
    try {
      const sent = (await this.call(target[0]!, form)) as {
        message_id?: number;
        chat?: { id?: number };
        message_thread_id?: number;
      };
      if (
        !positiveId(sent?.message_id) ||
        !Number.isSafeInteger(sent.chat?.id) ||
        String(sent.chat?.id) !== chatId ||
        sent.message_thread_id !== context?.threadId
      )
        throw new Error("missing Telegram acknowledgment");
      const messageId = String(sent.message_id);
      this.reactionTargets.remember(
        chatId,
        messageId,
        caption ?? "",
        context?.threadId,
      );
      return { messageId };
    } catch (error) {
      throw this.sendFailure(error, false);
    }
  }

  /** Ephemeral, never enqueued or recorded as a reaction target. Keep the
   * original receipt until cleanup, even if cancellation races the send. */
  async showTurnStatus(
    chatId: string,
    signal: AbortSignal,
    threadId: number | undefined,
    sample: () => { calls: number; waiting: boolean } | undefined,
  ) {
    const stop = AbortSignal.any([signal, this.abort.signal]);
    if (
      stop.aborted ||
      !this.telegramBotId ||
      this.options.allowedUserIds.length !== 1 ||
      String(this.options.allowedUserIds[0]) !== chatId ||
      (threadId !== undefined && !positiveId(threadId)) ||
      !sample()
    )
      return;
    const start = Date.now();
    const minute = 60_000;
    let id: number | undefined;
    let lastMinute = 0;
    try {
      while (!stop.aborted) {
        // Align with elapsed minutes without replaying missed ticks.
        await defaultSleep(minute - ((Date.now() - start) % minute), stop);
        if (stop.aborted) return;
        const status = sample();
        if (!status) return;
        this.ready();
        const elapsed = Math.floor((Date.now() - start) / minute);
        if (elapsed <= lastMinute) continue;
        lastMinute = elapsed;
        const text = `${elapsed} min · ${status.waiting ? "Waiting for approval" : "Active turn"} · Tool calls: ${status.calls}`;
        const receipt = await this.call(
          id ? "editMessageText" : "sendMessage",
          {
            chat_id: chatId,
            ...(id
              ? { message_id: id }
              : { message_thread_id: threadId, disable_notification: true }),
            text,
          },
          5000,
        );
        if (
          !isRecord(receipt) ||
          !positiveId(receipt.message_id) ||
          !isRecord(receipt.chat) ||
          !positiveId(receipt.chat.id) ||
          String(receipt.chat.id) !== chatId ||
          (receipt.chat.type !== undefined &&
            receipt.chat.type !== "private") ||
          (receipt.from !== undefined &&
            botId(receipt.from) !== this.telegramBotId) ||
          receipt.message_thread_id !== threadId ||
          (id !== undefined && id !== receipt.message_id)
        )
          return;
        id = receipt.message_id;
      }
    } finally {
      if (id)
        await this.call(
          "deleteMessage",
          { chat_id: chatId, message_id: id },
          5000,
        );
    }
  }

  async showCompaction(chatId: string, signal: AbortSignal, threadId?: number) {
    if (signal.aborted) return;
    this.ready();
    // Let an in-flight send finish so even a late receipt can be deleted.
    const sent = (await this.call(
      "sendMessage",
      {
        chat_id: chatId,
        message_thread_id: threadId,
        text: "Compacting context…",
        disable_notification: true,
      },
      5000,
    )) as { message_id: number };
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) return;
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    await this.call(
      "deleteMessage",
      { chat_id: chatId, message_id: sent.message_id },
      5000,
    );
  }

  async typing(
    chatId: string,
    signal?: AbortSignal,
    context?: { threadId?: number },
  ) {
    if (this.closed || this.stoppedReason) return;
    await this.call(
      "sendChatAction",
      {
        chat_id: chatId,
        message_thread_id: context?.threadId,
        action: "typing",
      },
      3000,
      signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal,
    ).catch(() => undefined);
  }

  private ready() {
    if (this.closed || this.stoppedReason || this.pausedUntil > Date.now())
      throw new ChannelOffline();
  }

  /**
   * Offline stays pending; a refusal is not-sent; anything that may have
   * reached the chat is uncertain. Once a part went out, any failure is
   * uncertain, so a retry cannot repeat that part.
   */
  private sendFailure(error: unknown, partial: boolean) {
    if (error instanceof TelegramError) {
      if (error.status === 401) {
        this.halt(
          `the bot token was rejected (${error.message}).`,
          "token rejected",
        );
        return partial
          ? new Error("part of the reply was sent before the channel stopped")
          : new ChannelOffline();
      }
      if (error.status === 429) {
        this.pausedUntil = Date.now() + (error.retryAfterMs ?? 30_000);
        return partial
          ? new Error(`part of the reply was sent; the rest was rate limited`)
          : new ChannelOffline();
      }
      if (error.status < 400 || error.status >= 500 || error.status === 408)
        return new Error(`send outcome unknown (${error.message})`);
      return partial
        ? new Error(
            `part of the reply was sent; the rest failed (${error.message})`,
          )
        : new ChannelNotSent(`send refused (${error.message})`, {
            cause: error,
          });
    }
    if (notConnected(error) && !partial) return new ChannelOffline();
    return new Error(
      `send outcome unknown (${error instanceof Error ? error.message : "connection failed"})`,
    );
  }

  /** Bot API call. JSON body, or multipart for files. The token never appears in errors. */
  private async call(
    method: string,
    body: Record<string, unknown> | FormData,
    timeoutMs = 30_000,
    outer?: AbortSignal,
  ) {
    const signals = [AbortSignal.timeout(timeoutMs), ...(outer ? [outer] : [])];
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${API}/bot${this.options.token}/${method}`,
        {
          method: "POST",
          ...(body instanceof FormData
            ? { body }
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
          redirect: "error",
          signal: AbortSignal.any(signals),
        },
      );
    } catch (error) {
      const failure = new Error(`${method}: connection failed`, {
        cause: (error as { cause?: unknown })?.cause,
      });
      throw failure;
    }
    let reply: Record<string, unknown> = {};
    try {
      reply = (await response.json()) as Record<string, unknown>;
    } catch {
      /* The status decides. */
    }
    if (!response.ok || reply.ok !== true) {
      const parameters = isRecord(reply.parameters) ? reply.parameters : {};
      // One plain line for logs and the outbox, as in pi-bot's redactedRefusal.
      throw new TelegramError(
        response.status,
        typeof reply.description === "string"
          ? reply.description
              .replaceAll(this.options.token, "[redacted]")
              .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
              .replace(/\s+/g, " ")
              .trim() || "error"
          : "error",
        typeof parameters.retry_after === "number"
          ? parameters.retry_after * 1000
          : undefined,
      );
    }
    return reply.result;
  }

  private halt(reason: string, readinessReason: string) {
    if (this.closed || this.stoppedReason) return;
    this.stoppedReason = reason;
    this.health.set("stopped", readinessReason);
    this.log.error(`Telegram: channel stopped: ${reason}`);
    this.abort.abort();
    // Kept alive on purpose: exiting would let a restart policy retry a bad token forever.
    if (!this.closed && !this.life) this.life = setInterval(() => {}, 60_000);
  }
}
