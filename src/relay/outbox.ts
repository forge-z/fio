import {
  ChannelNotSent,
  ChannelOffline,
  type Channel,
  type Logger,
  type WhatsAppFormat,
} from "../channels/channel.js";
import type { Store } from "../store.js";
import type { TeamDelivery } from "../team-delivery.js";
import { TELEGRAM_GROUP_ID, type InteractiveDelivery } from "./types.js";

function legacyChannel(chatId: string) {
  if (chatId === "console") return "console";
  if (chatId.startsWith("user:")) return "whatsapp";
  if (/^-?[1-9]\d*$/.test(chatId)) return "telegram";
}

// Colons are forbidden in configured bot names. Keep legacy Telegram rows
// intact and scope WhatsApp jobs and deliveries to the paired agent key.
export function scheduleNamespace(bot: string, channel: Channel) {
  return channel.id === "whatsapp" && channel.whatsappScope
    ? `wa:${channel.whatsappScope}:${bot}`
    : bot;
}

export function withdrawPending(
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
  cronDelivered?: (chatId: string, scheduleId: number, text: string) => void,
  teamCurrent?: (delivery: TeamDelivery) => boolean,
) {
  const rows = store.all<
    TeamDelivery & {
      id: number;
      reply_to: string | null;
      wa_format: WhatsAppFormat | null;
      schedule_id: number | null;
      agent_run_id: number | null;
    }
  >(
    `SELECT o.bot, o.id, o.chat_id, o.text, o.reply_to, o.wa_format, o.schedule_id, o.agent_run_id, o.team_task_id, o.telegram_sender_ids, o.thread_id,
            CASE WHEN o.team_task_id IS NOT NULL THEN o.channel ELSE COALESCE(o.channel, c.channel) END AS channel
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
    const teamActive =
      row.team_task_id === null
        ? undefined
        : () =>
            row.channel === channel.id &&
            row.schedule_id === null &&
            row.agent_run_id === null &&
            row.reply_to === null &&
            row.wa_format === (channel.id === "whatsapp" ? "markdown" : null) &&
            teamCurrent?.(row) === true;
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
    let cronReport: string | undefined;
    try {
      if (teamActive && !teamActive())
        throw new ChannelNotSent("Team delivery no longer authorized.");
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
      const text =
        row.agent_run_id != null
          ? store.get<{ text: string }>(
              "SELECT text FROM outbox WHERE id=?",
              row.id,
            )!.text
          : row.text;
      const sent = await channel.sendText(row.chat_id, text, {
        ...(delivery?.literal && { literal: true }),
        ...(channel.id === "whatsapp" &&
          (teamActive || delivery) && {
            active: teamActive ?? delivery?.active,
          }),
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
      // A gateway may accept a send without returning a usable receipt (or
      // only acknowledge some parts). Do not infer success or try it again.
      if (teamActive && channel.id !== "console" && !sent.messageId?.trim())
        throw new Error("Team delivery receipt unavailable.");
      store.run(
        "UPDATE outbox SET state='sent', result=?, updated_at=? WHERE id=?",
        sent.messageId ?? null,
        Date.now(),
        row.id,
      );
      delivered = true;
      if (sent.messageId && row.agent_run_id !== null) cronReport = text;
    } catch (error) {
      if (error instanceof ChannelOffline) {
        store.run(
          "UPDATE outbox SET state='pending', updated_at=? WHERE id=?",
          Date.now(),
          row.id,
        );
        // Cancellation may have raced a retry while the row was sending.
        if ((delivery && !delivery.active()) || (teamActive && !teamActive()))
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
    if (cronReport !== undefined && row.schedule_id !== null)
      cronDelivered?.(row.chat_id, row.schedule_id, cronReport);
    if (delivery) {
      deliveries.delete(row.id);
      if (delivery.active()) delivery.done(row.id, delivered);
    }
  }
  return { offline: false };
}
