/**
 * What every chat channel looks like to the relay. Ported from pi-bot's
 * `channel.ts` (generic parts only) plus a receive side: `start`, `stop` and
 * a best-effort `typing`.
 */

export type ChannelId = "telegram" | "whatsapp" | "console";
export type WhatsAppFormat = "markdown" | "approval" | "plain";

export type GatewayReadiness = Readonly<{
  status: "ready" | "degraded" | "stopped";
  reason: string;
  since: string;
}>;

export class GatewayHealth {
  private state?: GatewayReadiness;

  onChange?: (state: GatewayReadiness) => void;

  set(status: GatewayReadiness["status"], reason: string) {
    if (this.state?.status === status && this.state.reason === reason) return;
    this.state = { status, reason, since: new Date().toISOString() };
    this.onChange?.(this.state);
  }
}

/** One inbound message. `channel` is the channel that received it. */
export interface InboundMessage {
  channel: ChannelId;
  chatId: string;
  senderId: string;
  /** Platform message or synthetic event id, unique within the chat. */
  messageId: string;
  /** Receiving bot for Telegram inbox deduplication, retained on replay. */
  telegramBotId?: string;
  /** A user's reaction to a bot message, not a new message to react to. */
  reaction?: { emoji: string[]; snippet: string };
  /** Forwarded content has no reliable evidence of authorship. */
  forwarded?: boolean;
  /** The body or caption contains a blockquote entity. */
  hasBlockquote?: boolean;
  /** Body or caption. */
  text: string;
  /** Opaque button token. messageId identifies the menu, not a new message. */
  callbackData?: string;
  threadId?: number;
  mediaGroupId?: string;
  albumMessageIds?: string[];
  attachments?: {
    path: string;
    kind: string;
    mimeType?: string;
    size: number;
  }[];
  /** Verified author of a Telegram cron menu. */
  telegramCallbackBotId?: string;
  /** Private reply target and whether the incoming message was plain text. */
  telegramReply?: {
    messageId: string;
    botId?: string;
    quotedText?: string;
    text: boolean;
  };
  /**
   * What a Telegram message replies to or quotes, bounded. Someone else may
   * have written it: it is prompt data only, never a command.
   */
  replyContext?: {
    author: "bot" | "user" | "unknown";
    botId?: string;
    text?: string;
    quote?: string;
  };
  /** Base64 bytes. */
  image?: { data: string; mimeType: string };
  /** Base64 bytes. */
  audio?: { data: string; mimeType: string };
  /**
   * A message the channel cannot hand to the agent (video, sticker, ...).
   * `text` is the notice to send back. It never starts a turn.
   */
  unsupported?: boolean;
}

export interface OutboundMedia {
  kind: "audio" | "voice" | "photo" | "document";
  url?: string;
  /** Base64. */
  data?: string;
  filename?: string;
  mimeType?: string;
  caption?: string;
}

export interface ChannelSendResult {
  messageId?: string;
}

export type InlineKeyboard = { text: string; callback_data: string }[][];

export interface Channel {
  readonly id: ChannelId | "none";
  /** Stable scope of the official WhatsApp key; never a raw credential. */
  readonly whatsappScope?: string;
  isPrivateOwner?(id: string): boolean;
  readonly telegramFiles?: boolean;
  readonly telegramBotId?: string;
  /** Begins receiving. Resolves once the channel is set up; polling continues in the background. */
  start(
    onMessage: (message: InboundMessage) => Promise<void>,
    telegramWorkspace?: string,
    onReadiness?: (state: GatewayReadiness) => void,
  ): Promise<void>;
  stop(): Promise<void>;
  /**
   * `replyTo` is the inbound message this text answers. A channel that can
   * quote uses it on the first part only; others ignore it.
   */
  sendText(
    chatId: string,
    text: string,
    context?: {
      replyTo?: string;
      threadId?: number;
      literal?: boolean;
      waFormat?: WhatsAppFormat;
      scheduled?: boolean;
      active?: () => boolean;
      trackReaction?: false;
    },
  ): Promise<ChannelSendResult>;
  sendReaction?(
    chatId: string,
    messageId: string,
    emoji: string,
  ): Promise<void>;
  /** One ephemeral status. No raw tool or assistant content crosses this hook. */
  showTurnStatus?(
    chatId: string,
    signal: AbortSignal,
    threadId: number | undefined,
    sample: () => { calls: number; waiting: boolean } | undefined,
  ): Promise<void>;
  showCompaction?(
    chatId: string,
    signal: AbortSignal,
    threadId?: number,
  ): Promise<void>;
  /** Remove the bot's own active menu, if supported. */
  closeMenu?(chatId: string, messageId: string): Promise<void>;
  /** Send or replace a short-lived menu. Empty rows close the keyboard. */
  showMenu?(
    chatId: string,
    text: string,
    rows: InlineKeyboard,
    messageId?: string,
    threadId?: number,
    context?: { markdown?: boolean; silent?: boolean },
  ): Promise<string>;
  sendMedia(
    chatId: string,
    media: OutboundMedia,
    context?: { threadId?: number },
  ): Promise<ChannelSendResult>;
  /** Best effort. Never throws for a delivery problem. */
  typing(
    chatId: string,
    signal?: AbortSignal,
    context?: { threadId?: number },
  ): Promise<void>;
}

/** Nothing was handed to the transport. The row stays pending and is tried later. */
export class ChannelOffline extends Error {
  constructor() {
    super("Channel is offline.");
    this.name = "ChannelOffline";
  }
}

/**
 * The send failed before the transport was asked to deliver it, or the
 * platform refused it. Nothing reached the chat, so the row is failed and is
 * not retried. This is not an unknown outcome.
 */
export class ChannelNotSent extends Error {
  constructor(message = "Nothing was sent.", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelNotSent";
  }
}

/** Numbered list for text replies. */
export function numberedList(
  title: string,
  labels: readonly string[],
  footer = "Reply with the number.",
) {
  const lines = [title.trim(), ""];
  labels.forEach((label, index) => {
    lines.push(`${index + 1}. ${label}`);
  });
  lines.push("", footer);
  return lines.join("\n");
}

export function numberedApproval(
  title: string,
  choices: readonly { label: string }[],
) {
  return numberedList(
    title,
    choices.map((choice) => choice.label),
    "Reply with the number, or /stop.",
  );
}

/** A reply that is only a choice number. Anything else is a normal message. */
export function parseNumberedReply(text: string, count: number) {
  const match = /^(\d{1,2})$/.exec(text.trim());
  if (!match || count < 1) return undefined;
  const choice = Number(match[1]);
  if (!Number.isInteger(choice) || choice < 1 || choice > count)
    return undefined;
  return choice;
}

/**
 * Splits text into parts of at most `limit` UTF-16 units, preferring a line
 * break, then a space, in the second half of each part. A surrogate pair is
 * never cut.
 */
export function splitText(text: string, limit: number) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    const window = rest.slice(0, limit);
    const newline = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    if (newline >= limit / 2) cut = newline + 1;
    else if (space >= limit / 2) cut = space + 1;
    else if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length) parts.push(rest);
  return parts;
}

export interface AttachmentUrlPolicy {
  /** Exact HTTPS host names. Empty sends only attachments that carry bytes. */
  hosts: string[];
  timeoutMs: number;
  maxBytes: number;
}

export const ATTACHMENT_URL_DEFAULTS: AttachmentUrlPolicy = {
  hosts: [],
  timeoutMs: 20_000,
  maxBytes: 16 * 1024 * 1024,
};

const MAX_ATTACHMENT_REDIRECTS = 3;

function allowedAttachmentUrl(value: string, policy: AttachmentUrlPolicy) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password)
    return undefined;
  return policy.hosts.includes(url.hostname.toLowerCase()) ? url : undefined;
}

/**
 * Bytes of an outbound attachment (local copy of pi-bot's `mediaBytes`). A URL
 * is downloaded only from an allowed HTTPS host, at every redirect, within the
 * deadline and the byte cap.
 */
export async function mediaBytes(
  media: OutboundMedia,
  fetchImpl: typeof fetch,
  policy: AttachmentUrlPolicy,
) {
  if (media.data) return Buffer.from(media.data, "base64");
  if (!media.url) throw new Error("attachment has no bytes");
  const signal = AbortSignal.timeout(policy.timeoutMs);
  let next = media.url;
  for (let hop = 0; hop <= MAX_ATTACHMENT_REDIRECTS; hop += 1) {
    const url = allowedAttachmentUrl(next, policy);
    if (!url)
      throw new Error(
        "attachment URL not allowed: the host is not in attachment_urls.hosts",
      );
    let response: Response;
    try {
      response = await fetchImpl(url, { redirect: "manual", signal });
    } catch {
      throw new Error("attachment download failed");
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      next = new URL(location, url).href;
      continue;
    }
    if (!response.ok) throw new Error("attachment download failed");
    return limitedBody(response, policy.maxBytes);
  }
  throw new Error("attachment download failed: too many redirects");
}

/** Reads a response body, refusing more than `maxBytes`. */
export async function limitedBody(response: Response, maxBytes: number) {
  const tooLarge = () =>
    new Error("attachment is larger than the allowed size");
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof Error && error.message === tooLarge().message)
      throw error;
    throw new Error("attachment download failed");
  }
  return Buffer.concat(chunks);
}

export interface Logger {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

export function prefixed(log: Logger, prefix: string): Logger {
  return {
    info: (line) => log.info(`${prefix} ${line}`),
    warn: (line) => log.warn(`${prefix} ${line}`),
    error: (line) => log.error(`${prefix} ${line}`),
  };
}

export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
