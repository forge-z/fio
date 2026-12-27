import { panelRows } from "./panel.js";
import { isDeepStrictEqual } from "node:util";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { AcpAgent } from "../agents/acp.js";
import {
  selector,
  SessionQuotaError,
  SessionSetupError,
  type Choices,
} from "../agents/options.js";
import { configureChat } from "../agents/preferences.js";
import type { Channel } from "../channels/channel.js";
import { selectionMenu } from "../channels/telegram-menu.js";
import {
  formatWhatsAppSelection,
  resolveWhatsAppOptionValue,
} from "../channels/whatsapp-selection.js";
import type { BotConfig } from "../config.js";
import type { SessionRow, Store } from "../store.js";
import {
  MAX_MENUS,
  MENU_TTL_MS,
  type ChatState,
  type SelectionMenu,
} from "./types.js";

export interface SelectionHost {
  readonly bot: BotConfig;
  readonly channel: Channel;
  readonly store: Store;
  readonly now: () => number;
  isStopped(): boolean;
  isWhatsApp(): boolean;
  allowedWhatsAppOwner(id: string): boolean;
  clearWhatsAppHarnessConfirm(): void;
  showModelPicker(chat: ChatState, messageId: string): Promise<void>;
  say(chat: ChatState, text: string): number;
  schedule(chat: ChatState, task: () => Promise<void>, busy?: boolean): void;
  withSessionSetup<T>(
    chat: ChatState,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  session(
    chat: ChatState,
    signal: AbortSignal,
    rotateIfDue?: boolean,
  ): Promise<{ agent: AcpAgent; row: SessionRow; handoff?: string }>;
  armIdleExit(chat: ChatState): void;
}

export class SelectionController {
  readonly menus = new Map<string, SelectionMenu>();

  constructor(private readonly host: SelectionHost) {}

  get(chatKey: string) {
    return this.menus.get(chatKey);
  }

  delete(chatKey: string) {
    this.menus.delete(chatKey);
  }

  clear() {
    this.menus.clear();
  }

  // Selections live on the promise chain, outside the queue cleared by /stop.
  scheduleSelection(chat: ChatState, task: () => Promise<void>) {
    chat.pendingSelections.add(task);
    this.host.schedule(chat, async () => {
      if (chat.pendingSelections.delete(task) && !this.host.isStopped())
        await task();
    });
  }

  async click(chat: ChatState, messageId: string, token: string) {
    const menu = this.menus.get(chat.key);
    const action = menu?.actions.get(token);
    const row = this.host.store.activeSession(this.host.bot.name, chat.key);
    const agent = chat.agent;
    // Check inside the chat queue. A click must never start or load a session.
    // An ACP refresh can repeat the same config values in a new array.
    if (
      !menu ||
      !action ||
      menu.messageId !== messageId ||
      menu.expiresAt <= this.host.now() ||
      row?.id !== menu.sessionRowId ||
      !agent?.alive ||
      chat.loaded !== row.session_id ||
      !isDeepStrictEqual(agent.configs(row.session_id), menu.configs)
    ) {
      this.host.say(chat, "Menu expired. Use /model or /thinking again.");
      return;
    }
    // Consume every sibling before the first await, including on failure.
    this.menus.delete(chat.key);
    if (action === "cancel") {
      await this.showSelection(chat, "Selection cancelled.", messageId);
      return;
    }
    if (action === "back") {
      await this.host.showModelPicker(chat, messageId);
      return;
    }
    await this.select(
      chat,
      menu.field,
      "value" in action ? action.value : undefined,
      {
        agent,
        row,
        messageId,
        page: "page" in action ? action.page : 0,
        modelPicker: menu.modelPicker,
        backToHarness: menu.backToHarness,
      },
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
      modelPicker?: boolean;
      backToHarness?: boolean;
    },
  ) {
    // Menus live only in this process. Never queue a dead keyboard for retry.
    if (
      !this.host.isWhatsApp() &&
      chat.threadId === undefined &&
      this.host.channel.showMenu &&
      (menu || messageId)
    ) {
      const view =
        menu &&
        selectionMenu(menu.field, menu.option, menu.page, menu.backToHarness);
      try {
        const id = await this.host.channel.showMenu(
          chat.chatId,
          view ? [text, view.text].filter(Boolean).join("\n") : text,
          panelRows(chat, messageId, view?.rows ?? [], this.host.now()),
          messageId,
        );
        if (menu && view) {
          const now = this.host.now();
          for (const [key, old] of this.menus)
            if (old.expiresAt <= now) this.menus.delete(key);
          if (this.menus.size >= MAX_MENUS)
            this.menus.delete(this.menus.keys().next().value!);
          this.menus.set(chat.key, {
            messageId: id,
            sessionRowId: menu.row.id,
            configs: menu.configs,
            field: menu.field,
            modelPicker: menu.modelPicker,
            backToHarness: menu.backToHarness,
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
      text = this.host.isWhatsApp()
        ? formatWhatsAppSelection(field, option, text)
        : [
            text,
            `Current ${field}: ${option.current}`,
            ...option.values.map((id) => `/${command} ${id}`),
          ]
            .filter(Boolean)
            .join("\n");
    }
    this.host.say(chat, text);
  }

  async select(
    chat: ChatState,
    field: keyof Choices,
    value?: string,
    click?: {
      agent: AcpAgent;
      row: SessionRow;
      messageId: string;
      page: number;
      modelPicker?: boolean;
      backToHarness?: boolean;
    },
    pickerMessageId?: string,
    backToHarness?: boolean,
  ) {
    if (this.host.isStopped()) return;
    if (this.host.isWhatsApp() && !this.host.allowedWhatsAppOwner(chat.chatId))
      return;
    this.menus.delete(chat.key);
    const label = field === "model" ? "Model" : "Effort";
    const messageId = click?.messageId ?? pickerMessageId;
    try {
      if (
        !click &&
        field === "model" &&
        (value === "reset" ||
          (this.host.isWhatsApp() && value?.trim().toLowerCase() === "reset"))
      ) {
        if (this.host.isWhatsApp()) this.host.clearWhatsAppHarnessConfirm();
        chat.effortWarning = undefined;
        this.host.store.resetPreferences(
          this.host.bot.name,
          chat.key,
          this.host.now(),
        );
        const agent = chat.agent;
        chat.agent = undefined;
        chat.loaded = undefined;
        await agent?.close();
        if (this.host.isStopped()) return;
        if (
          this.host.isWhatsApp() &&
          !this.host.allowedWhatsAppOwner(chat.chatId)
        )
          return;
        this.host.say(
          chat,
          "Model and effort reset. The next session will use bot defaults.",
        );
        return;
      }
      const { agent, row } =
        click ??
        (await this.host.withSessionSetup(chat, (signal) =>
          this.host.session(chat, signal, false),
        ));
      clearTimeout(chat.idleTimer);
      if (this.host.isStopped() || (!click && chat.cancelled)) return;
      if (
        this.host.isWhatsApp() &&
        !this.host.allowedWhatsAppOwner(chat.chatId)
      )
        return;
      const saved = this.host.store.preferences(this.host.bot.name, chat.key);
      // A stale preference must never lock the user out of the live menus.
      let notice = "";
      if (!click && (value === undefined || field === "effort")) {
        try {
          if (field === "effort" && value !== undefined)
            await agent.choose(row.session_id, {
              model: saved.model ?? this.host.bot.agent.model,
            });
          else
            notice = (
              await configureChat(
                agent,
                row.session_id,
                this.host.bot.agent,
                saved,
              )
            ).warning;
        } catch (error) {
          if (!(error instanceof SessionSetupError)) throw error;
          if (value !== undefined) {
            if (error instanceof SessionQuotaError) throw error;
            throw new SessionSetupError(
              error.message + " Check /model or use /model reset.",
            );
          }
          notice = error.message;
        }
      }
      if (this.host.isStopped()) return;
      if (
        this.host.isWhatsApp() &&
        !this.host.allowedWhatsAppOwner(chat.chatId)
      )
        return;
      const configs = agent.configs(row.session_id);
      const option = selector(configs, field);
      if (!option?.values.length) {
        await this.showSelection(
          chat,
          `${label} selection is not advertised by this agent session. ${notice}`.trim(),
          messageId,
        );
        return;
      }
      const resolvedValue =
        value === undefined
          ? undefined
          : this.host.isWhatsApp()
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
            modelPicker: click?.modelPicker ?? backToHarness !== undefined,
            backToHarness: click?.backToHarness ?? backToHarness,
          },
        );
        return;
      }
      const {
        configs: updated,
        next,
        warning,
      } = await configureChat(
        agent,
        row.session_id,
        this.host.bot.agent,
        saved,
        {
          [field]: resolvedValue,
        },
      );
      if (this.host.isStopped()) return;
      if (
        this.host.isWhatsApp() &&
        !this.host.allowedWhatsAppOwner(chat.chatId)
      )
        return;
      this.host.store.savePreferences(this.host.bot.name, chat.key, next);
      chat.effortWarning = warning;
      const confirmed =
        `${label} set to ${resolvedValue} for this chat. ${warning}`.trim();
      const effort =
        field === "model" && this.host.isWhatsApp()
          ? selector(updated, "effort")
          : undefined;
      await this.showSelection(
        chat,
        confirmed,
        messageId,
        effort?.values.length
          ? { field: "effort", row, configs: updated, option: effort }
          : undefined,
      );
    } catch (error) {
      if (this.host.isStopped() || (!click && chat.cancelled)) return;
      if (
        this.host.isWhatsApp() &&
        !this.host.allowedWhatsAppOwner(chat.chatId)
      )
        return;
      await this.showSelection(
        chat,
        `Could not configure ${field}. ${error instanceof SessionSetupError ? error.message : "Check the agent and its login."}`,
        messageId,
      );
    } finally {
      this.host.armIdleExit(chat);
    }
  }
}
