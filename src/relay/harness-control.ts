import { HarnessRecovery } from "./fallback.js";
import { panelRows } from "./panel.js";
import type { Channel, InboundMessage } from "../channels/channel.js";
import {
  harnessConfirmMenu,
  harnessPickerMenu,
} from "../channels/telegram-menu.js";
import {
  createConfirmationCode,
  formatWhatsAppHarnessConfirmPrompt,
  formatWhatsAppHarnessList,
  matchesConfirmationCode,
  matchesPendingTarget,
  parseWhatsAppHarnessSubcommand,
  resolveWhatsAppHarnessChoice,
  WHATSAPP_HARNESS_CONFIRM_TTL_MS,
  type WhatsAppHarnessConfirm,
} from "../channels/whatsapp-selection.js";
import type { BotConfig } from "../config.js";
import {
  currentHarness,
  describeHarnesses,
  formatTelegramHarnessList,
  harnessPickerChoicesAsync,
  harnessKey,
  HarnessSwitchError,
  prepareSwitch,
  type HarnessPickerState,
} from "../harness-switch.js";
import { SwitchBusy, type HarnessSwitchRequest } from "../restart.js";
import {
  BUSY_SWITCH,
  MENU_TTL_MS,
  type ChatState,
  type RelayOptions,
} from "./types.js";

export interface HarnessHost {
  readonly bot: BotConfig;
  readonly channel: Channel;
  readonly options: RelayOptions;
  readonly now: () => number;
  readonly shutdownSignal: AbortSignal;
  isStopped(): boolean;
  isTelegram(): boolean;
  isWhatsApp(): boolean;
  allowedWhatsAppOwner(id: string): boolean;
  isSwitchBusy(ownBusyTasks?: number): boolean;
  currentTemporaryOffer(chatId: string): symbol | undefined;
  say(chat: ChatState, text: string): number;
  notify(chat: ChatState, text: string): void;
  openModelOptions(
    chat: ChatState,
    messageId?: string,
    backToHarness?: boolean,
  ): void;
  schedule(chat: ChatState, task: () => Promise<void>, busy?: boolean): void;
  pinChat(chat: ChatState): () => void;
}

export class HarnessController {
  // Object identity binds consent to this exact in-process restart, never to
  // a concurrent CLI request, a serialized token or a future switch.
  private readonly switchGuards = new WeakMap<
    HarnessSwitchRequest,
    () => boolean
  >();
  private readonly transfers = new WeakMap<
    HarnessSwitchRequest,
    { key: string; consent: symbol }
  >();
  private readonly pickerGenerations = new WeakMap<ChatState, symbol>();
  private switchGeneration = 0;
  private waHarnessConfirm?: WhatsAppHarnessConfirm;
  private waHarnessConfirmGen = 0;
  private cancelSwitch?: () => void;

  readonly recovery: HarnessRecovery;

  constructor(private readonly host: HarnessHost) {
    this.recovery = new HarnessRecovery(host);
  }

  get activeConfirm() {
    return this.waHarnessConfirm;
  }

  get isSwitching() {
    return !!this.cancelSwitch;
  }

  cancelPendingSwitch() {
    this.cancelSwitch?.();
  }

  getSwitchGuard(request?: HarnessSwitchRequest) {
    return request && this.switchGuards.get(request);
  }

  consumeTransfer(request?: HarnessSwitchRequest) {
    if (!request) return undefined;
    const transfer = this.transfers.get(request);
    this.transfers.delete(request);
    return transfer;
  }

  clearMenusAfterSwitch() {
    this.recovery.clear();
    this.switchGeneration++;
    this.clearWhatsAppHarnessConfirm();
  }

  clearWhatsAppHarnessConfirm(): boolean {
    const had = this.waHarnessConfirm !== undefined;
    this.waHarnessConfirm = undefined;
    this.waHarnessConfirmGen++;
    return had;
  }

  /** Textual WhatsApp `/harness` with explicit expiring nonnumeric confirmation. */
  whatsappHarnessCommand(
    chat: ChatState,
    message: InboundMessage,
    args: string,
    previousInputId?: string,
  ) {
    const sub = parseWhatsAppHarnessSubcommand(args);
    if (sub.kind === "recovery") {
      this.clearWhatsAppHarnessConfirm();
      return this.recovery.show(chat);
    }
    if (sub.kind === "cancel") {
      const had = this.clearWhatsAppHarnessConfirm();
      this.host.say(
        chat,
        had ? "Harness switch cancelled." : "No pending harness switch.",
      );
      return;
    }
    const control = this.host.options.harness;
    if (!control) {
      this.clearWhatsAppHarnessConfirm();
      this.host.say(
        chat,
        "Harness changes require fio run with a config file.",
      );
      return;
    }
    const options = {
      configFile: control.configFile,
      bot: this.host.bot.name,
      env: this.host.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
    const reportError = (error: unknown) => {
      if (this.host.isStopped() || !this.host.allowedWhatsAppOwner(chat.chatId))
        return;
      this.host.say(
        chat,
        error instanceof HarnessSwitchError
          ? error.message
          : "Harness command failed. Check the configuration.",
      );
    };
    if (sub.kind === "list" || sub.kind === "current" || sub.kind === "usage") {
      this.clearWhatsAppHarnessConfirm();
      this.host.schedule(
        chat,
        async () => {
          if (
            this.host.isStopped() ||
            !this.host.allowedWhatsAppOwner(chat.chatId)
          )
            return;
          try {
            const reply =
              sub.kind === "list"
                ? formatWhatsAppHarnessList(
                    await harnessPickerChoicesAsync(options),
                  )
                : sub.kind === "current"
                  ? currentHarness({ ...options, telegram: true })
                  : "Usage: /harness [list | current | recovery | use <name> | cancel]";
            if (
              this.host.isStopped() ||
              !this.host.allowedWhatsAppOwner(chat.chatId)
            )
              return;
            this.host.say(chat, reply);
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    if (sub.kind === "use") {
      this.clearWhatsAppHarnessConfirm();
      if (this.cancelSwitch) {
        this.host.say(chat, "A harness switch is already in progress.");
        return;
      }
      if (this.host.isSwitchBusy() || chat.approval) {
        this.host.say(chat, BUSY_SWITCH);
        return;
      }
      const gen = ++this.waHarnessConfirmGen;
      const sourceMessageId = message.messageId;
      const owner = message.senderId;
      this.host.schedule(
        chat,
        async () => {
          if (
            this.host.isStopped() ||
            gen !== this.waHarnessConfirmGen ||
            chat.lastInputId !== sourceMessageId ||
            !this.host.allowedWhatsAppOwner(chat.chatId)
          )
            return;
          if (this.cancelSwitch) {
            this.host.say(chat, "A harness switch is already in progress.");
            return;
          }
          if (this.host.isSwitchBusy() || chat.approval) {
            this.host.say(chat, BUSY_SWITCH);
            return;
          }
          try {
            const state = await harnessPickerChoicesAsync(options);
            if (
              this.host.isStopped() ||
              gen !== this.waHarnessConfirmGen ||
              chat.lastInputId !== sourceMessageId ||
              !this.host.allowedWhatsAppOwner(chat.chatId)
            )
              return;
            if (this.cancelSwitch) {
              this.host.say(chat, "A harness switch is already in progress.");
              return;
            }
            if (this.host.isSwitchBusy() || chat.approval) {
              this.host.say(chat, BUSY_SWITCH);
              return;
            }
            const resolved = resolveWhatsAppHarnessChoice(state, sub.target);
            if (!resolved.ok) {
              this.host.say(chat, resolved.message);
              return;
            }
            if (resolved.option.current) {
              this.host.say(chat, `Already using ${resolved.option.label}.`);
              return;
            }
            const code = createConfirmationCode();
            this.waHarnessConfirm = {
              owner,
              chatId: chat.chatId,
              sourceMessageId,
              currentKey: state.currentKey,
              target: {
                key: resolved.option.key,
                selector: resolved.option.selector,
                target: resolved.option.target,
                label: resolved.option.label,
              },
              code,
              expiresAt: this.host.now() + WHATSAPP_HARNESS_CONFIRM_TTL_MS,
            };
            this.host.say(
              chat,
              formatWhatsAppHarnessConfirmPrompt(
                state.bot,
                resolved.option.label,
                code,
                WHATSAPP_HARNESS_CONFIRM_TTL_MS,
              ),
            );
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    // Single-use: consume the pending confirmation before any await.
    const pending = this.waHarnessConfirm;
    this.waHarnessConfirm = undefined;
    const gen = ++this.waHarnessConfirmGen;
    const confirmMessageId = message.messageId;
    if (!pending) {
      this.host.say(
        chat,
        "No pending harness switch. Use /harness to choose again.",
      );
      return;
    }
    if (
      pending.owner !== message.senderId ||
      pending.chatId !== chat.chatId ||
      pending.sourceMessageId !== previousInputId
    ) {
      this.host.say(
        chat,
        "Harness confirmation is no longer valid. Use /harness to choose again.",
      );
      return;
    }
    if (this.host.now() >= pending.expiresAt) {
      this.host.say(
        chat,
        "Harness confirmation expired. Use /harness to choose again.",
      );
      return;
    }
    if (!matchesConfirmationCode(pending.code, sub.arg)) {
      this.host.say(
        chat,
        "Invalid harness confirmation code. Use /harness to choose again.",
      );
      return;
    }
    if (this.cancelSwitch) {
      this.host.say(chat, "A harness switch is already in progress.");
      return;
    }
    if (this.host.isSwitchBusy() || chat.approval) {
      this.host.say(chat, BUSY_SWITCH);
      return;
    }
    // The code was consumed before expiry. Keep checking identity and input, not validation latency.
    const stillValid = () =>
      !this.host.isStopped() &&
      this.host.isWhatsApp() &&
      this.host.allowedWhatsAppOwner(chat.chatId) &&
      gen === this.waHarnessConfirmGen &&
      chat.lastInputId === confirmMessageId &&
      !chat.approval;
    this.host.schedule(
      chat,
      async () => {
        if (!stillValid()) return;
        if (this.cancelSwitch) {
          this.host.say(chat, "A harness switch is already in progress.");
          return;
        }
        if (this.host.isSwitchBusy()) {
          this.host.say(chat, BUSY_SWITCH);
          return;
        }
        try {
          const state = await harnessPickerChoicesAsync(options);
          if (!stillValid()) return;
          const matched = matchesPendingTarget(state, pending);
          if (!matched) {
            this.host.say(
              chat,
              "Selection changed. Use /harness to choose again.",
            );
            return;
          }
          if (this.cancelSwitch) {
            this.host.say(chat, "A harness switch is already in progress.");
            return;
          }
          if (this.host.isSwitchBusy()) {
            this.host.say(chat, BUSY_SWITCH);
            return;
          }
          this.harnessCommand(
            chat,
            `use ${matched.target}`,
            matched.label,
            undefined,
            stillValid,
          );
        } catch (error) {
          reportError(error);
        }
      },
      false,
    );
  }

  /** Manual, private-chat harness list and change. See harness-switch.ts. */
  harnessCommand(
    chat: ChatState,
    args: string,
    displayLabel?: string,
    transfer?: { key: string; consent: symbol },
    guard?: () => boolean,
    onSwitched?: () => void,
  ) {
    if (/^recovery$/i.test(args)) return this.recovery.show(chat);
    const control = this.host.options.harness;
    if (!control) {
      this.host.say(
        chat,
        "Harness changes require fio run with a config file.",
      );
      return;
    }
    const use = /^use\s+(.+)$/is.exec(args);
    const options = {
      configFile: control.configFile,
      bot: this.host.bot.name,
      env: this.host.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
    const reportError = (error: unknown) => {
      if (
        this.host.isStopped() ||
        (this.host.isWhatsApp() && !this.host.allowedWhatsAppOwner(chat.chatId))
      )
        return;
      this.host.say(
        chat,
        error instanceof HarnessSwitchError
          ? error.message
          : "Harness command failed. Check the configuration.",
      );
    };
    if (!use) {
      // Preserve serial chat command order without marking read-only commands busy.
      this.host.schedule(
        chat,
        async () => {
          if (this.host.isStopped()) return;
          try {
            if (!args && this.host.isTelegram() && this.host.channel.showMenu) {
              await this.showHarnessPicker(chat, options);
              return;
            }
            this.host.say(
              chat,
              !args || /^list$/i.test(args)
                ? this.host.isTelegram()
                  ? formatTelegramHarnessList(
                      await harnessPickerChoicesAsync(options),
                    )
                  : describeHarnesses(options)
                : /^current$/i.test(args)
                  ? currentHarness({
                      ...options,
                      telegram: this.host.isTelegram(),
                    })
                  : "Usage: /harness [list | current | recovery | use <name>]",
            );
          } catch (error) {
            reportError(error);
          }
        },
        false,
      );
      return;
    }
    // Refuse at once rather than queueing behind a running turn or pending apply.
    if (this.cancelSwitch) {
      this.host.say(chat, "A harness switch is already in progress.");
      return;
    }
    if (this.host.isSwitchBusy()) {
      this.host.say(chat, BUSY_SWITCH);
      return;
    }
    let ownBusy = 0;
    const busy = () => this.host.isSwitchBusy(ownBusy);
    this.host.schedule(chat, async () => {
      if (this.host.isStopped() || (guard && !guard())) return;
      ownBusy = 1;
      try {
        const pending = await prepareSwitch({
          ...options,
          signal: this.host.shutdownSignal,
          target: use[1],
          telegramDisplay: this.host.isTelegram() || this.host.isWhatsApp(),
          displayLabel,
          restart: async (request) => {
            if (guard && !guard())
              throw new SwitchBusy("Harness confirmation is no longer valid.");
            if (guard) this.switchGuards.set(request, guard);
            if (transfer) this.transfers.set(request, transfer);
            try {
              await control.restart(request);
            } finally {
              this.switchGuards.delete(request);
              this.transfers.delete(request);
            }
          },
          busy,
        });
        if (this.host.isStopped() || (guard && !guard())) {
          pending.cancel();
          return;
        }
        if (busy()) {
          pending.cancel();
          this.host.say(chat, BUSY_SWITCH);
          return;
        }
        try {
          this.host.say(
            chat,
            this.host.isTelegram() || this.host.isWhatsApp()
              ? `Validated ${pending.handle}. Switching now.`
              : `Validated ${pending.handle} (${pending.label}). Switching now.`,
          );
        } catch (error) {
          pending.cancel();
          throw error;
        }
        // Detach apply via setImmediate so this command releases its own
        // chat queue slot before publish and fresh busy/CAS checks.
        const releaseChat = this.host.pinChat(chat);
        const timer = setImmediate(() => {
          this.cancelSwitch = undefined;
          if (this.host.isStopped() || (guard && !guard())) {
            pending.cancel();
            if (
              !this.host.isStopped() &&
              this.host.allowedWhatsAppOwner(chat.chatId)
            )
              this.host.notify(
                chat,
                "Harness switch cancelled. Use /harness to choose again.",
              );
            releaseChat();
            return;
          }
          void pending
            .apply()
            .then(
              (text) => {
                if (
                  !this.host.isWhatsApp() ||
                  this.host.allowedWhatsAppOwner(chat.chatId)
                )
                  this.host.notify(chat, text);
                if (!this.host.isStopped()) onSwitched?.();
              },
              (error: unknown) => {
                if (
                  !this.host.isWhatsApp() ||
                  this.host.allowedWhatsAppOwner(chat.chatId)
                )
                  this.host.notify(
                    chat,
                    error instanceof HarnessSwitchError
                      ? error.message
                      : "Harness switch failed. The previous configuration was kept.",
                  );
              },
            )
            .finally(releaseChat);
        });
        this.cancelSwitch = () => {
          clearImmediate(timer);
          this.cancelSwitch = undefined;
          pending.cancel();
          releaseChat();
        };
      } catch (error) {
        reportError(error);
      } finally {
        ownBusy = 0;
      }
    });
  }

  async showModelPicker(chat: ChatState, messageId?: string) {
    const canSwitch =
      this.host.bot.channel?.type === "telegram" &&
      this.host.bot.channel.allowedUserIds.length === 1;
    await this.showHarnessPicker(
      chat,
      canSwitch ? this.telegramPickerOptions() : undefined,
      messageId,
      true,
    );
  }

  private telegramPickerOptions() {
    const control = this.host.options.harness;
    if (!control) return;
    return {
      configFile: control.configFile,
      bot: this.host.bot.name,
      env: this.host.options.env ?? process.env,
      accountsDir: control.accountsDir,
    };
  }

  private startPickerAction(chat: ChatState) {
    chat.harnessMenu = undefined;
    const generation = Symbol();
    const switchGeneration = this.switchGeneration;
    this.pickerGenerations.set(chat, generation);
    return () =>
      !this.host.isStopped() &&
      switchGeneration === this.switchGeneration &&
      this.pickerGenerations.get(chat) === generation;
  }

  private async showHarnessPicker(
    chat: ChatState,
    options: ReturnType<HarnessController["telegramPickerOptions"]>,
    messageId?: string,
    modelPicker = false,
  ) {
    const active = this.startPickerAction(chat);
    let state: HarnessPickerState | undefined;
    if (options) {
      try {
        state = await harnessPickerChoicesAsync(options);
      } catch (error) {
        if (!modelPicker) throw error;
      }
    }
    if (!active()) return;
    const currentKey =
      state?.currentKey ??
      harnessKey(this.host.bot.agent, options?.accountsDir);
    state ??= { bot: this.host.bot.name, currentKey, options: [] };
    if (modelPicker && !state.options.some((choice) => choice.current)) {
      state.options.push({
        key: currentKey,
        label: "Current harness",
        current: true,
        selector: "",
        target: "",
        legacy: false,
      });
    }
    if (modelPicker && state.options.length === 1) {
      this.host.openModelOptions(chat, messageId);
      return;
    }
    if (!this.host.channel.showMenu) {
      if (modelPicker) this.host.openModelOptions(chat, messageId);
      else if (!messageId)
        this.host.say(chat, formatTelegramHarnessList(state));
      return;
    }
    const view = harnessPickerMenu(state, modelPicker);
    try {
      const id = await this.host.channel.showMenu(
        chat.chatId,
        view.text,
        panelRows(chat, messageId, view.rows, this.host.now()),
        messageId,
      );
      if (!active()) return;
      chat.harnessMenu = {
        modelPicker,
        messageId: id,
        botId: this.host.channel.telegramBotId,
        currentKey: state.currentKey,
        expiresAt: this.host.now() + MENU_TTL_MS,
        actions: view.actions,
      };
    } catch {
      if (!active()) return;
      if (modelPicker) this.host.openModelOptions(chat, messageId);
      else if (!messageId)
        this.host.say(chat, formatTelegramHarnessList(state));
    }
  }

  clickHarness(chat: ChatState, message: InboundMessage, token: string) {
    const menu = chat.harnessMenu;
    if (
      !menu ||
      menu.messageId !== message.messageId ||
      menu.botId !== message.telegramCallbackBotId
    )
      return;
    const action = menu.actions.get(token);
    if (!action) return;
    const active = this.startPickerAction(chat);
    if (this.host.now() >= menu.expiresAt) return;
    const showMenu = this.host.channel.showMenu?.bind(this.host.channel);
    if (action.kind === "models") {
      this.host.openModelOptions(chat, menu.messageId, true);
      return;
    }
    if (action.kind === "close") {
      void showMenu?.(
        chat.chatId,
        `Harness · ${this.host.bot.name}\nClosed.`,
        [],
        menu.messageId,
      ).catch(() => {});
      return;
    }
    if (
      this.host.bot.channel?.type !== "telegram" ||
      this.host.bot.channel.allowedUserIds.length !== 1
    )
      return;
    const options = this.telegramPickerOptions();
    if (!options) return;
    if (action.kind === "back") {
      return this.showHarnessPicker(
        chat,
        options,
        menu.messageId,
        menu.modelPicker,
      ).catch(() => {});
    }
    // Bind the confirmation to the chat as it was when the target was picked.
    const lastInputId = chat.lastInputId;
    return harnessPickerChoicesAsync(options).then(
      async (state) => {
        if (!active()) return;
        const matched =
          state.currentKey === menu.currentKey
            ? state.options.find(
                (o) =>
                  o.key === action.key &&
                  o.selector === action.selector &&
                  o.target === action.target &&
                  o.label === action.label,
              )
            : undefined;
        if (
          !matched ||
          matched.current ||
          (action.kind === "confirm" &&
            (menu.lastInputId !== chat.lastInputId ||
              action.consent !== this.host.currentTemporaryOffer(chat.chatId)))
        ) {
          if (action.kind === "pick")
            return this.showHarnessPicker(
              chat,
              options,
              menu.messageId,
              menu.modelPicker,
            ).catch(() => {});
          else
            void showMenu?.(
              chat.chatId,
              `Harness · ${state.bot}\nSelection changed. Run ${menu.modelPicker ? "/model" : "/harness"} again.`,
              [],
              menu.messageId,
            ).catch(() => {});
          return;
        }
        if (action.kind === "pick") {
          if (!showMenu) return;
          const view = harnessConfirmMenu(
            state.bot,
            matched,
            this.host.currentTemporaryOffer(chat.chatId),
          );
          return showMenu(
            chat.chatId,
            view.text,
            panelRows(chat, menu.messageId, view.rows, this.host.now()),
            menu.messageId,
          )
            .then((id) => {
              if (!active()) return;
              chat.harnessMenu = {
                lastInputId,
                modelPicker: menu.modelPicker,
                messageId: id,
                botId: this.host.channel.telegramBotId,
                currentKey: state.currentKey,
                expiresAt: this.host.now() + MENU_TTL_MS,
                actions: view.actions,
              };
            })
            .catch(() => {});
        }
        const switching = showMenu?.(
          chat.chatId,
          `Harness · ${state.bot}\nSwitching to ${matched.label}…`,
          [],
          menu.messageId,
        ).catch(() => {});
        const modelGuard = () =>
          active() &&
          menu.lastInputId === chat.lastInputId &&
          !this.host.currentTemporaryOffer(chat.chatId);
        if (menu.modelPicker) {
          await switching;
          if (!modelGuard()) return;
        }
        this.harnessCommand(
          chat,
          `use ${matched.target}`,
          matched.label,
          action.consent
            ? { key: matched.key, consent: action.consent }
            : undefined,
          menu.modelPicker ? modelGuard : undefined,
          menu.modelPicker
            ? () => this.host.openModelOptions(chat, menu.messageId, true)
            : undefined,
        );
      },
      () => {
        if (!active()) return;
        void showMenu?.(
          chat.chatId,
          `Harness · ${this.host.bot.name}\nSelection unavailable. Run ${menu.modelPicker ? "/model" : "/harness"} again.`,
          [],
          menu.messageId,
        ).catch(() => {});
      },
    );
  }
}
