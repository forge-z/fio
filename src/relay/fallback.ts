import type { InboundMessage } from "../channels/channel.js";
import { HarnessSwitchError, recoveryInventory } from "../harness-switch.js";
import type { HarnessHost } from "./harness-control.js";
import type { ChatState } from "./types.js";

const NOTICE_TTL_MS = 15 * 60_000;

/** A local advisory, never a continuation token. Keep no prompt, provider
 * payload, tool details, target or authority to switch. */
export class HarnessRecovery {
  private notices = new WeakMap<
    ChatState,
    { rowId: number; at: number; sawTool: boolean }
  >();

  constructor(private readonly host: HarnessHost) {}

  private owner(chat: ChatState) {
    if (this.host.isStopped() || chat.threadId !== undefined) return false;
    if (chat.channel === "whatsapp")
      return this.host.allowedWhatsAppOwner(chat.chatId);
    const channel = this.host.bot.channel;
    return (
      chat.channel === "telegram" &&
      this.host.isTelegram() &&
      channel?.type === "telegram" &&
      channel.allowedUserIds.length === 1 &&
      /^[1-9]\d*$/.test(chat.chatId) &&
      String(channel.allowedUserIds[0]) === chat.chatId
    );
  }

  clear(chat?: ChatState) {
    if (chat) this.notices.delete(chat);
    else this.notices = new WeakMap();
  }

  private eligible(chat: ChatState, batch: InboundMessage[]) {
    const m = batch[0];
    if (
      !this.owner(chat) ||
      batch.length !== 1 ||
      m.channel !== chat.channel ||
      m.senderId !== chat.chatId ||
      m.chatId !== chat.chatId ||
      m.threadId !== undefined ||
      m.callbackData !== undefined ||
      m.forwarded ||
      m.reaction ||
      m.unsupported ||
      m.hasBlockquote ||
      m.mediaGroupId ||
      m.attachments?.length ||
      m.image ||
      m.audio ||
      !m.text.trim() ||
      m.text.trimStart().startsWith("/")
    )
      return false;
    return true;
  }

  // Setup may include a handoff prompt, but no prompt for this input, and
  // there need not be a session row to attach a last-turn notice to.
  setupNotice(chat: ChatState, batch: InboundMessage[]) {
    if (this.eligible(chat, batch))
      return "The harness reported a quota limit during setup. Fio stopped before sending the regular prompt. Check prior actions. /harness recovery shows manual options.";
  }

  noteQuota(
    chat: ChatState,
    batch: InboundMessage[],
    rowId: number,
    sawTool: boolean,
  ) {
    if (!this.eligible(chat, batch)) return;
    this.notices.set(chat, { rowId, at: this.host.now(), sawTool });
    return this.status(chat, rowId);
  }

  private summary(chat: ChatState, rowId?: number) {
    const notice = this.notices.get(chat);
    if (!notice || notice.rowId !== rowId || !this.owner(chat)) return;
    const elapsed = this.host.now() - notice.at;
    if (elapsed < 0 || elapsed >= NOTICE_TTL_MS) return;
    return (
      "The harness reported a quota limit on the last turn. " +
      (notice.sawTool ? "Fio saw tool activity." : "Actions may have run.")
    );
  }

  status(chat: ChatState, rowId?: number) {
    const summary = this.summary(chat, rowId);
    if (summary)
      return `${summary} Check results before continuing. /harness recovery shows manual options.`;
  }

  private accounts() {
    const { bot, options } = this.host;
    if (!options.harness)
      return "Account changes require fio run with a config file.";
    try {
      const inventory = recoveryInventory(
        {
          configFile: options.harness.configFile,
          accountsDir: options.harness.accountsDir,
          env: options.env,
          bot: bot.name,
        },
        bot,
      );
      return [
        inventory,
        "An account switch affects the whole bot, billing and tool access. Future turns can share history and memory with another provider.",
        "Only if you agree, choose manually with /harness. Check /status before sending a new, limited instruction.",
      ].join("\n");
    } catch (error) {
      return error instanceof HarnessSwitchError
        ? error.message
        : "Account inventory unavailable. Check fio setup.";
    }
  }

  show(chat: ChatState) {
    if (!this.owner(chat)) return;
    if (this.host.currentTemporaryOffer(chat.chatId)) {
      this.host.say(
        chat,
        "Temporary context active. Recovery review unavailable; nothing shared.",
      );
      return;
    }
    const { bot, options } = this.host;
    const row = options.store.activeSession(bot.name, chat.key);
    const lines = [
      "Manual recovery · review only",
      this.summary(chat, row?.id) ??
        "No recent ACP quota signal for this session's regular prompts. Remaining quota is unknown.",
      "Check the chat, files and external actions first. Do not resend the failed request.",
    ];
    if (this.host.isSwitchBusy())
      lines.push("Bot busy. Wait for turns, approvals and tasks to finish.");
    else
      lines.push(
        "If limited, wait for the provider to reset usage or review the chat model with /model.",
        this.accounts(),
      );
    this.host.say(chat, lines.join("\n"));
  }
}
