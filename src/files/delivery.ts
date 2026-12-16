import { createHash } from "node:crypto";
import { extname } from "node:path";
import {
  ChannelOffline,
  ChannelNotSent,
  type Channel,
  type OutboundMedia,
} from "../channels/channel.js";
import type { Store } from "../store.js";
import { readFileForSend } from "./workspace.js";

interface DeliveryOptions {
  store: Store;
  channel: Channel;
  botName: string;
  chatId: string;
  threadId?: number;
  turnId: string;
  scope: string;
  active: () => boolean;
}

export class FileDeliveryError extends Error {}

const types: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
};

function parse(input: unknown) {
  const invalid = new FileDeliveryError(
    "Expected a file path, optional document, photo or audio kind and caption up to 1024 characters.",
  );
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !Object.hasOwn(input, "path") ||
    Object.keys(input).some((k) => !["path", "kind", "caption"].includes(k))
  )
    throw invalid;
  const { path, kind = "document", caption } = input as Record<string, unknown>;
  if (
    typeof path !== "string" ||
    !path.trim() ||
    (kind !== "document" && kind !== "photo" && kind !== "audio") ||
    (caption !== undefined &&
      (typeof caption !== "string" ||
        caption.length > 1024 ||
        caption.includes("\0")))
  )
    throw invalid;
  return { path, kind, caption } as const;
}

// Adapted from pi-bot (MIT, Copyright 2026 ForgeZ, see LICENSE). A NULL receipt covers
// both an in-flight request and a crash before its outcome was recorded.
const schema = `
CREATE TABLE IF NOT EXISTS file_deliveries (
  target TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  message_id TEXT,
  PRIMARY KEY (target,turn_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS unresolved_file ON file_deliveries(target)
  WHERE message_id IS NULL;
`;

export async function deliverFile(
  options: DeliveryOptions,
  input: unknown,
): Promise<string> {
  const { store, channel, botName, chatId, threadId, turnId, scope, active } =
    options;
  const { path, kind, caption } = parse(input);
  const inactive = new FileDeliveryError("No active Telegram turn.");
  if (channel.id !== "telegram" || !active()) throw inactive;
  let media: OutboundMedia;
  let target: string;
  try {
    const { bytes, filename } = readFileForSend(scope, path);
    if (!bytes.length) throw new Error();
    media = {
      kind,
      filename,
      caption,
      data: bytes.toString("base64"),
      mimeType:
        types[extname(filename).toLowerCase()] ?? "application/octet-stream",
    };
    target = createHash("sha256")
      .update(JSON.stringify([botName, chatId, threadId]))
      .update(bytes)
      .digest("hex");
  } catch {
    throw new FileDeliveryError(
      `Cannot send this file. Save the requested output in this conversation’s directory ${JSON.stringify(scope)} and use a path relative to it, not the working directory. Use a non-empty, non-sensitive regular file up to 50 MiB, not a link.`,
    );
  }

  const uncertain = new FileDeliveryError(
    "File delivery is unconfirmed. Check Telegram. Automatic retries are blocked.",
  );
  const rejected = new FileDeliveryError(
    "File was not sent. Telegram is offline or refused the upload.",
  );
  const release = () =>
    store.run(
      "DELETE FROM file_deliveries WHERE target=? AND turn_id=? AND message_id IS NULL",
      target,
      turnId,
    );
  try {
    store.db.exec(schema);
    const claim = store.run(
      "INSERT INTO file_deliveries(target,turn_id) VALUES(?,?) ON CONFLICT DO NOTHING",
      target,
      turnId,
    );
    if (!claim.changes) {
      const receipt = store.get<{ message_id: string | null }>(
        "SELECT message_id FROM file_deliveries WHERE target=? AND turn_id=?",
        target,
        turnId,
      );
      if (receipt?.message_id) return receipt.message_id;
      throw uncertain;
    }
    if (!active()) {
      release();
      throw inactive;
    }
    let messageId: string | undefined;
    try {
      ({ messageId } = await channel.sendMedia(chatId, media, { threadId }));
    } catch (error) {
      if (error instanceof ChannelNotSent || error instanceof ChannelOffline) {
        release();
        throw rejected;
      }
      throw uncertain;
    }
    if (
      typeof messageId !== "string" ||
      !/^[1-9]\d*$/.test(messageId) ||
      !Number.isSafeInteger(Number(messageId))
    )
      throw uncertain;
    if (
      !store.run(
        "UPDATE file_deliveries SET message_id=? WHERE target=? AND turn_id=?",
        messageId,
        target,
        turnId,
      ).changes
    )
      throw uncertain;
    return messageId;
  } catch (error) {
    throw error === inactive || error === rejected ? error : uncertain;
  }
}
