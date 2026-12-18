import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { isAgyAcp } from "../agy.js";
import {
  numberedApproval,
  parseNumberedReply,
  type Channel,
  type InboundMessage,
  type InlineKeyboard,
  type WhatsAppFormat,
} from "../channels/channel.js";
import { whatsappApproval } from "../channels/whatsapp-format.js";
import type { BotConfig } from "../config.js";
import type { Store } from "../store.js";
import {
  CANCEL,
  type ChatState,
  type InteractiveDelivery,
  type PendingApproval,
} from "./types.js";

function approvalPreview(text: string, limit: number) {
  if (text.length <= limit) return text;
  const end = /[\uD800-\uDBFF]/.test(text[limit - 1]!) ? limit - 1 : limit;
  return text.slice(0, end).trimEnd() + "…";
}

function cardText(title: string, kind: acp.ToolCallUpdate["kind"]) {
  const header = "**The agent asks for permission:**";
  if (kind === "execute" || /[\r\n]/.test(title) || title.length > 100) {
    const fence = "`".repeat(
      Math.max(3, ...(title.match(/`+/g) ?? []).map((run) => run.length + 1)),
    );
    return `${header}\n\n${fence}\n${title}\n${fence}`;
  }
  return `${header}\n\n${escapeMarkdown(title)}`;
}

function escapeMarkdown(text: string) {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

export function approvalOption(request: acp.RequestPermissionRequest) {
  return (
    request.options.find((option) => option.kind === "allow_always") ??
    request.options.find((option) => option.kind === "allow_once")
  );
}

export function approvePermission(
  request: acp.RequestPermissionRequest,
): acp.RequestPermissionResponse | undefined {
  const allow = approvalOption(request);
  if (allow)
    return { outcome: { outcome: "selected", optionId: allow.optionId } };
}

export function scheduledPermissionModes(agent: BotConfig["agent"]) {
  if (isAgyAcp(agent)) return ["auto", "accept-edits"];
  switch (basename(agent.command)) {
    case "codex-acp":
      return ["agent"];
    case "claude-agent-acp":
      return ["auto", "acceptEdits"];
  }
}

export function rejectionOption(request: acp.RequestPermissionRequest) {
  return (
    request.options.find((option) => option.kind === "reject_once") ??
    request.options.find((option) => option.kind === "reject_always")
  );
}

export function denyPermission(
  request: acp.RequestPermissionRequest,
): acp.RequestPermissionResponse {
  const reject = rejectionOption(request);
  return {
    outcome: reject
      ? { outcome: "selected", optionId: reject.optionId }
      : { outcome: "cancelled" },
  };
}

export interface ApprovalHost {
  readonly deck?: import("../deck/channel.js").DeckChannel;
  readonly bot: BotConfig;
  readonly channel: Channel;
  readonly store: Store;
  readonly now: () => number;
  isStopped(): boolean;
  isTelegram(): boolean;
  isWhatsApp(): boolean;
  allowedWhatsAppOwner(id: string): boolean;
  say(
    chat: ChatState,
    text: string,
    replyTo?: string,
    senders?: string[],
    waFormat?: WhatsAppFormat,
    delivery?: InteractiveDelivery,
  ): number;
  withdraw(id: number): void;
  stopChat(chat: ChatState, senderId: string): void;
}

export class ApprovalController {
  constructor(private readonly host: ApprovalHost) {}

  respondDeck(chat: ChatState, id: number, optionId: string | null) {
    const approval = chat.approval;
    if (
      !approval ||
      approval.id !== id ||
      approval.expiresAt <= this.host.now()
    )
      return false;
    if (optionId === null) this.cancelApproval(chat);
    else {
      if (!approval.options.some((option) => option.optionId === optionId))
        return false;
      this.host.store.resolveApproval(
        id,
        "selected",
        optionId,
        this.host.now(),
      );
      approval.answer({ outcome: "selected", optionId });
    }
    return true;
  }

  cancelApproval(chat: ChatState) {
    if (!chat.approval) return;
    this.host.store.resolveApproval(
      chat.approval.id,
      "cancelled",
      null,
      this.host.now(),
    );
    chat.approval.answer({ outcome: "cancelled" });
  }

  permission(
    chat: ChatState,
    request: acp.RequestPermissionRequest,
    { autoApprove = false }: { autoApprove?: boolean } = {},
  ): Promise<acp.RequestPermissionResponse> {
    const turn = chat.turn;
    if (chat.handoff || !turn || request.sessionId !== turn.sessionId)
      return Promise.resolve(denyPermission(request));
    const next = turn.deliveries.then(() => {
      if (
        this.host.isStopped() ||
        turn.stopped ||
        turn.finished ||
        chat.turn !== turn
      )
        return denyPermission(request);
      if (autoApprove) {
        const approval = approvePermission(request);
        if (approval) return approval;
      }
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
    const rawTitle = request.toolCall.title;
    const title = rawTitle?.trim() || "a tool call";
    const id = this.host.store.createApproval(
      this.host.bot.name,
      chat.chatId,
      request.sessionId,
      title,
      request.options,
      this.host.now(),
    );
    const deck = chat.channel === "deck" ? this.host.deck : undefined;
    const code =
      !deck && this.host.isWhatsApp()
        ? randomBytes(6).toString("hex")
        : undefined;
    const preview = approvalPreview(title, 800);
    const text = code
      ? whatsappApproval(
          rawTitle || title,
          request.options.map((o) => o.name),
          code,
        )
      : numberedApproval(
          `The agent asks for permission:\n${preview}`,
          request.options.map((option) => ({ label: option.name })),
        );
    const card = cardText(
      preview,
      rawTitle?.trim() ? request.toolCall.kind : undefined,
    );
    const editCard = (id: string, text: string) =>
      this.host.channel.showMenu?.(chat.chatId, text, [], id, undefined, {
        markdown: true,
      });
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
        this.host.store.resolveApproval(
          id,
          "timeout",
          reject?.optionId ?? null,
          this.host.now(),
        );
        answer(
          reject
            ? { outcome: "selected", optionId: reject.optionId }
            : { outcome: "cancelled" },
        );
        if (!deck)
          this.host.say(
            chat,
            `The approval timed out; ${reject ? "rejected" : "cancelled"}.`,
          );
      }, this.host.bot.approvals.timeoutMinutes * 60_000);
      let resolvedText: string | undefined;
      const answer = (outcome: acp.RequestPermissionOutcome) => {
        clearTimeout(timer);
        buttons.clear();
        if (chat.approval === approval) chat.approval = undefined;
        deck?.resolved(chat.chatId, id);
        if (approval.outboxId) this.host.withdraw(approval.outboxId);
        const choice =
          outcome.outcome === "selected" &&
          request.options.find((o) => o.optionId === outcome.optionId)?.name;
        const result = choice
          ? `**Answer:** ${escapeMarkdown(approvalPreview(choice.replace(/\s+/g, " ").trim(), 120))}`
          : "Cancelled.";
        resolvedText = `${card}\n\n${result}`;
        if (approval.cardId)
          void editCard(approval.cardId, resolvedText)?.catch(() => undefined);
        resolve({ outcome });
      };
      const approval: PendingApproval = {
        delivered: false,
        code,
        id,
        options: request.options,
        actors: chat.batchSenders ?? [chat.chatId],
        buttons,
        expiresAt:
          this.host.now() + this.host.bot.approvals.timeoutMinutes * 60_000,
        answer,
      };
      chat.approval = approval;
      if (deck && chat.deckTurnId) {
        deck.request({
          chatId: chat.chatId,
          turnId: chat.deckTurnId,
          approvalId: id,
          title: preview,
          options: request.options.map(({ optionId, name, kind }) => ({
            optionId,
            name: approvalPreview(name, 256),
            kind,
          })),
          expiresAt: approval.expiresAt,
        });
        return;
      }
      void this.showApproval(chat, approval, text, rows, card, (id) =>
        resolvedText ? editCard(id, resolvedText) : undefined,
      );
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
    card: string,
    closeResolved: (id: string) => Promise<string> | undefined,
  ) {
    const privateTelegram =
      this.host.isTelegram() && !chat.chatId.startsWith("-");
    if (
      privateTelegram &&
      this.host.channel.showMenu &&
      !chat.turn?.pendingRows.size
    ) {
      try {
        const id = await this.host.channel.showMenu(
          chat.chatId,
          card,
          rows,
          undefined,
          chat.threadId,
          { markdown: true },
        );
        if (approval.buttons.size) {
          approval.cardId = id;
          approval.delivered = true;
        }
        // Answered while the card was on its way.
        else await closeResolved(id);
        return;
      } catch {
        approval.buttons.clear();
      }
    }
    if (chat.approval === approval)
      approval.outboxId = this.host.say(
        chat,
        text,
        undefined,
        undefined,
        "approval",
        {
          literal: this.host.isTelegram(),
          active: () =>
            !this.host.isStopped() &&
            chat.approval === approval &&
            this.host.now() < approval.expiresAt,
          done: (_, sent) => {
            approval.delivered = sent;
          },
        },
      );
  }

  /** One button press. Bound to its card, chat, topic, senders and expiry. */
  press(chat: ChatState, message: InboundMessage, token: string) {
    const approval = chat.approval;
    const value = approval?.buttons.get(token);
    if (
      !approval ||
      value === undefined ||
      approval.cardId !== message.messageId ||
      !approval.actors.includes(message.senderId)
    ) {
      this.host.say(
        chat,
        "This approval is no longer pending. Use the newest approval card, or /stop.",
      );
      return;
    }
    if (approval.expiresAt <= this.host.now()) {
      this.host.say(chat, "This approval button expired. Use /stop to cancel.");
      return;
    }
    approval.buttons.clear();
    if (value === CANCEL) {
      this.host.stopChat(chat, message.senderId);
      return;
    }
    this.host.store.resolveApproval(
      approval.id,
      "selected",
      value,
      this.host.now(),
    );
    approval.answer({ outcome: "selected", optionId: value });
  }

  /**
   * Handles a textual approval reply (WhatsApp `/approve <code> <n>` or
   * numbered reply). Returns true if the message was consumed and should not
   * be queued for the agent.
   */
  handleTextReply(
    chat: ChatState,
    message: InboundMessage,
    text: string,
    replyToSender: (text: string, replyTo?: string) => void,
    now: number,
  ): boolean {
    const isWhatsApp = this.host.isWhatsApp();
    const approve = isWhatsApp && /^\/approve\b/i.test(text);
    if (approve && !chat.approval) {
      replyToSender("Approval expired.");
      return true;
    }
    if (!chat.approval) return false;
    const answer = isWhatsApp
      ? /^\/approve\s+([a-f0-9]+)\s+(\d+)$/i.exec(text)
      : undefined;
    if (
      isWhatsApp &&
      (!answer ||
        answer[1] !== chat.approval.code ||
        chat.approval.expiresAt <= now ||
        !this.host.allowedWhatsAppOwner(message.senderId))
    ) {
      replyToSender(
        "Use the current /approve code and option number, or /stop.",
      );
      return true;
    }
    const choice =
      chat.approval.actors.includes(message.senderId) &&
      parseNumberedReply(answer?.[2] ?? text, chat.approval.options.length);
    if (choice) {
      if (!chat.approval.delivered || chat.approval.expiresAt <= now) {
        replyToSender(
          "That reply was ignored. The request had not arrived or had expired.",
        );
        return true;
      }
      const option = chat.approval.options[choice - 1]!;
      this.host.store.resolveApproval(
        chat.approval.id,
        "selected",
        option.optionId,
        now,
      );
      chat.approval.answer({
        outcome: "selected",
        optionId: option.optionId,
      });
      return true;
    }
    if (isWhatsApp) {
      replyToSender("Invalid approval option.");
      return true;
    }
    replyToSender(
      `An approval is waiting: ${chat.approval.cardId ? "use its buttons" : "reply with its number"}, or /stop. This message goes to the agent after it.`,
    );
    return false;
  }
}
