import { panelRows } from "./panel.js";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAgent, AgentExited } from "../agents/acp.js";
import { acpFailureReason, AgentTimeout } from "../agents/errors.js";
import {
  AgentSessionError,
  ChoiceError,
  SessionSetupError,
} from "../agents/options.js";
import type { Channel, InboundMessage, Logger } from "../channels/channel.js";
import { cronMenu, pruneCronMenus } from "../channels/telegram-crons.js";
import {
  DEFAULT_TASK_TIMEOUT_MINUTES,
  smartCronTimeoutFor,
  type BotConfig,
} from "../config.js";
import type { AutomaticMemory } from "../memory/automatic.js";
import {
  describeCronCorrection,
  listCronCorrections,
  removeCronCorrection,
} from "../memory/cron-corrections.js";
import { containsCredential } from "../memory/entries.js";
import { ScheduledOutput } from "../schedule/agent-output.js";
import {
  claimAgentRun,
  claimWindow,
  cronCommand,
  digest,
  enqueueDue,
  finishAgentRun,
  forgetUnverifiedReports,
  markRunUncertain,
  openScheduler,
  ScheduleError,
  whatsappCronCommand,
  type AgentRun,
  type AgentRunOutcome,
  type Schedule,
} from "../schedule/schedules.js";
import { transaction, type Store } from "../store.js";
import {
  approvePermission,
  denyPermission,
  scheduledPermissionModes,
} from "./approvals.js";
import { scheduleNamespace } from "./outbox.js";
import { stripReactionDirectives } from "./reaction.js";
import { SCHEDULE_POLL_MS, type ChatState } from "./types.js";

export interface ScheduleHost {
  readonly bot: BotConfig;
  readonly channel: Channel;
  readonly store: Store;
  readonly log: Logger;
  readonly now: () => number;
  readonly automatic: AutomaticMemory;
  readonly zone: string;
  isStopped(): boolean;
  isTelegram(): boolean;
  isWhatsApp(): boolean;
  allowedTelegramUser(id: string): boolean;
  allowedSchedule(id: string): boolean;
  agentProcess(): {
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
  };
  mcpServers(
    agent: AcpAgent,
    chat?: ChatState,
    signal?: AbortSignal,
  ): Promise<{ servers: acp.McpServer[]; notice?: string }>;
  header(channel: string, count: number): string;
  soulBlock(): string;
  skillBlock(): string;
  flush(): Promise<void>;
  chat(message: InboundMessage): ChatState;
  say(chat: ChatState, text: string): number;
}

export class ScheduleController {
  private scheduleWorker?: Promise<void>;
  private releaseScheduler?: () => void;
  taskAbort?: AbortController;
  private unrecordedRun?: number;
  private scheduleTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly host: ScheduleHost) {}

  get scheduleBot() {
    return scheduleNamespace(this.host.bot.name, this.host.channel);
  }

  get hasRunningTask() {
    return !!this.taskAbort;
  }

  get hasWorker() {
    return !!this.scheduleWorker;
  }

  get worker() {
    return this.scheduleWorker;
  }

  forgetUnverifiedReports(chatId: string) {
    forgetUnverifiedReports(this.host.store, this.scheduleBot, chatId);
  }

  prepareStart() {
    if (this.host.isTelegram()) {
      pruneCronMenus(
        this.host.store,
        this.host.bot.name,
        this.host.channel.telegramBotId,
        (id) => this.host.allowedTelegramUser(id),
        this.host.now(),
      );
    }
    if (this.host.isTelegram() || this.host.isWhatsApp()) {
      this.releaseScheduler = openScheduler(
        this.host.store,
        this.scheduleBot,
        this.host.isTelegram()
          ? {
              botId: this.host.channel.telegramBotId,
              allowed: (id) => this.host.allowedTelegramUser(id),
            }
          : undefined,
      );
      this.host.store.run(
        "DELETE FROM schedule_grants WHERE bot=?",
        this.scheduleBot,
      );
    }
  }

  startPolling() {
    const poll = () => {
      try {
        void this.tick().catch(() =>
          this.host.log.error("Schedule flush failed."),
        );
      } catch {
        this.host.log.error("Could not enqueue due schedules. Will retry.");
      }
    };
    this.scheduleTimer = setInterval(poll, SCHEDULE_POLL_MS);
    this.scheduleTimer.unref();
    poll();
  }

  beginStop() {
    clearInterval(this.scheduleTimer);
    this.taskAbort?.abort();
  }

  finishStop() {
    this.releaseScheduler?.();
    this.releaseScheduler = undefined;
  }

  revokeScheduleGrant(chat: ChatState) {
    if (chat.scheduleKey)
      this.host.store.run(
        "DELETE FROM schedule_grants WHERE digest=?",
        digest(chat.scheduleKey),
      );
  }

  tick(): Promise<void> {
    if (
      this.host.isStopped() ||
      (!this.host.isTelegram() && !this.host.isWhatsApp())
    )
      return Promise.resolve();
    enqueueDue(this.host.store, this.scheduleBot, this.host.now(), (id) =>
      this.host.allowedSchedule(id),
    );
    return this.flushSchedules();
  }

  async openCronMenu(
    message: InboundMessage,
    scope: { bot: string; chat_id: string; timezone: string },
    open: boolean,
    authorized: () => boolean,
  ) {
    const error = await cronMenu(
      this.host.store,
      scope,
      this.host.channel,
      message,
      this.host.now(),
      open,
      authorized,
      () =>
        void this.flushSchedules().catch(() =>
          this.host.log.error("Schedule flush failed."),
        ),
      (row) => {
        if (this.scheduleWorker || !authorized()) return false;
        void this.flushSchedules(row).catch(() =>
          this.host.log.error("Preview failed."),
        );
        return true;
      },
      (id, rows) =>
        panelRows(this.host.chat(message), id, rows, this.host.now(), "Tools"),
    );
    if (error && authorized()) this.host.say(this.host.chat(message), error);
  }

  async handleCronCommand(
    chat: ChatState,
    message: InboundMessage,
    args: string,
    scope: { bot: string; chat_id: string; timezone: string },
    authorized: () => boolean,
    replyToSender: (text: string, replyTo?: string) => void,
    now: number,
  ) {
    if (
      message.threadId !== undefined ||
      message.senderId !== message.chatId ||
      !this.host.allowedSchedule(message.chatId)
    ) {
      replyToSender(
        "Schedules are available only in an authorized private chat.",
      );
      return;
    }
    if (
      !args &&
      this.host.channel.showMenu &&
      this.host.channel.telegramBotId
    ) {
      await this.openCronMenu(message, scope, true, authorized);
      return;
    }
    let reply: string;
    try {
      const correction = /^(correction|remove-correction)(?:\s|$)/i.exec(args);
      reply = this.host.isWhatsApp()
        ? whatsappCronCommand(
            this.host.store,
            { ...scope, bot: this.scheduleBot },
            args,
            now,
          )
        : correction
          ? this.correctionCommand(message, scope, args, authorized)
          : cronCommand(this.host.store.db, scope, args, now) +
            (/^list$/i.test(args)
              ? "\n/crons correction <id>\n/crons remove-correction <id>"
              : "");
    } catch (error) {
      reply =
        error instanceof ScheduleError
          ? error.message
          : "Schedule operation failed. Check /crons.";
    }
    // Zero marks a private scheduling response, never a schedule ID.
    this.host.store.enqueue(
      this.scheduleBot,
      chat.chatId,
      reply,
      undefined,
      now,
      0,
    );
    if (this.host.isWhatsApp()) void this.flushSchedules();
    else void this.host.flush();
  }

  private correctionCommand(
    message: InboundMessage,
    scope: { bot: string; chat_id: string },
    args: string,
    authorized: () => boolean,
  ) {
    if (!authorized() || message.forwarded || message.unsupported)
      throw new ScheduleError(
        "Corrections are available only in an authorized private Telegram chat.",
      );
    const match = /^(correction|remove-correction)\s+#?(\d+)$/i.exec(args);
    const id = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(id) || id < 1)
      return "Use /crons correction <id> or /crons remove-correction <id>.";
    const db = this.host.store.db;
    return transaction(db, () => {
      const [row] = listCronCorrections(db, scope.bot, scope.chat_id, id);
      if (!row)
        return `No current correction for Smart Cron #${id} in this chat.`;
      if (match[1].toLowerCase() === "correction")
        return `Smart Cron #${id}\n${describeCronCorrection(row)}`;
      removeCronCorrection(db, row);
      return `Removed correction from Smart Cron #${id}.`;
    });
  }

  // Manual and timed occurrences share one durable queue. A slow agent must
  // not block the normal outbox or a user's interactive session.
  async flushSchedules(preview?: Schedule) {
    let worker = this.scheduleWorker;
    if (!worker) {
      let active = true;
      worker = (async () => {
        try {
          if (preview) {
            const outcome = await this.executeTask({
              ...preview,
              schedule_id: preview.id,
              timeout_minutes: smartCronTimeoutFor(
                this.host.bot.smartCronTimeoutMinutes,
                preview.id,
              ),
            });
            const report = outcome.error
              ? "Failed: " + outcome.error
              : outcome.result === "NOTHING"
                ? "Silent (NOTHING)"
                : outcome.result || "Failed: Empty agent response";
            const snippet = report
              .slice(0, 3900)
              .replace(/[\uD800-\uDBFF]$/, "");
            if (
              !this.host.isStopped() &&
              this.host.allowedSchedule(preview.chat_id)
            )
              await this.host.channel
                .showMenu?.(
                  preview.chat_id,
                  `Preview · agent task #${preview.id}\n\n${snippet}${report.length > snippet.length ? "…" : ""}`,
                  [],
                )
                .catch(() =>
                  this.host.log.warn("Could not display the task preview."),
                );
          }
          while (!this.host.isStopped()) {
            // Keep the ID until SQLite accepts the terminal state. A restart
            // independently recovers any remaining running row as uncertain.
            if (this.unrecordedRun !== undefined) {
              markRunUncertain(
                this.host.store,
                this.scheduleBot,
                this.unrecordedRun,
                this.host.now(),
              );
              this.unrecordedRun = undefined;
            }
            const botId = this.host.channel.telegramBotId;
            const run =
              claimAgentRun(
                this.host.store,
                this.scheduleBot,
                this.host.now(),
                this.host.bot.smartCronTimeoutMinutes,
              ) ??
              (this.host.isTelegram() &&
                botId &&
                claimWindow(
                  this.host.store,
                  this.scheduleBot,
                  botId,
                  this.host.now(),
                  (id) => this.host.allowedTelegramUser(id),
                  this.host.bot.smartCronTimeoutMinutes,
                ));
            if (!run) break;
            const outcome = await this.executeTask(run);
            const completedAt = this.host.now();
            // Retry only the guarded transaction, never the agent or its tools.
            for (let attempt = 1; attempt <= 2; attempt++) {
              try {
                finishAgentRun(
                  this.host.store,
                  this.scheduleBot,
                  run,
                  completedAt,
                  outcome,
                );
                break;
              } catch {
                if (attempt === 2) {
                  this.host.log.error("Could not save an agent task result.");
                  this.unrecordedRun = run.id;
                }
              }
            }
            if (!this.host.isStopped()) await this.host.flush();
          }
        } finally {
          active = false;
          this.scheduleWorker = undefined;
        }
      })();
      if (active) this.scheduleWorker = worker;
    }
    await Promise.all([this.host.flush(), worker]);
  }

  private async executeTask(
    run: Omit<AgentRun, "id">,
  ): Promise<AgentRunOutcome> {
    const window = run.windowBotId !== undefined;
    const allowed = () =>
      !this.host.isStopped() &&
      this.host.allowedSchedule(run.chat_id) &&
      (!window ||
        (this.host.isTelegram() &&
          this.host.channel.telegramBotId === run.windowBotId));
    const unavailable = (): AgentRunOutcome =>
      this.host.isStopped()
        ? { interrupted: true, error: "Task interrupted during shutdown." }
        : { error: "Scheduled chat is no longer authorized." };
    if (!allowed()) return unavailable();
    const controller = new AbortController();
    this.taskAbort = controller;
    const timeoutMinutes = run.timeout_minutes ?? DEFAULT_TASK_TIMEOUT_MINUTES;
    const deadline = setTimeout(
      () => controller.abort(new AgentTimeout()),
      timeoutMinutes * 60_000,
    );
    let sessionId: string | undefined;
    let agent: AcpAgent | undefined;
    let notice: string | undefined;
    let phase = "harness initialization";
    const withNotice = (error: string) =>
      notice ? error + "\n\n" + notice : error;
    const output = new ScheduledOutput();
    let refused = false;
    try {
      agent = await AcpAgent.start({
        ...this.host.agentProcess(),
        // Never forward adapter diagnostics, which may contain the prompt.
        log: { info() {}, warn() {}, error() {} },
        signal: controller.signal,
        sessionMode: window
          ? undefined
          : scheduledPermissionModes(this.host.bot.agent),
        onPermission: async (request) => {
          if (window) {
            refused = true;
            return denyPermission(request);
          }
          return (
            (!controller.signal.aborted && allowed()
              ? approvePermission(request)
              : undefined) ?? denyPermission(request)
          );
        },
        choices: {
          model: run.model ?? this.host.bot.agent.model,
          effort: run.effort ?? this.host.bot.agent.effort,
        },
        sessionTimeoutMs: 120_000,
      });
      if (!allowed()) return unavailable();
      // An OAuth refresh may be shared by other sessions. Stop waiting for
      // it on cancellation without cancelling the other callers' refresh.
      const { signal } = controller;
      signal.throwIfAborted();
      phase = "MCP setup";
      const resolved = window
        ? { servers: [], notice: undefined }
        : await Promise.race([
            this.host.mcpServers(agent, undefined, signal),
            new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            }),
          ]);
      signal.throwIfAborted();
      if (!allowed()) return unavailable();
      notice = resolved.notice;
      phase = "session setup";
      ({ sessionId } = await agent.newSession(
        this.host.bot.agent.cwd,
        resolved.servers,
        signal,
      ));
      if (!allowed()) return unavailable();
      if (refused)
        return { sessionId, error: "Scheduled tool permission denied." };
      // Read-only: the cron prompt is never captured as the owner's words.
      const context =
        window || !this.host.isTelegram()
          ? ""
          : this.host.automatic.telegramCronRecall(
              run.chat_id,
              run.text,
              run.schedule_id,
            );
      const reportMissing =
        "Report any part of the task you could not complete.";
      const instruction = notice
        ? notice + " " + reportMissing
        : "If there is nothing to report, reply with exactly NOTHING.";
      const monitor =
        this.host.isTelegram() && run.text.startsWith("[monitor]\n");
      const text = [
        context +
          this.host.header(this.host.channel.id, 1) +
          this.host.soulBlock() +
          this.host.skillBlock(),
        "Execute this scheduled task now. Return only the finished result for this chat, without progress, credentials, raw tool data or diagnostic traces. Do not repeat the prompt, schedule more work or send messages yourself.",
        instruction,
        ...(monitor
          ? [
              "Only for a successful, routine monitoring status, put [routine] alone on the first line before the report. Identical reports may be suppressed. Never mark alerts, changes, errors, incomplete checks or reminders.",
            ]
          : []),
        "",
        run.text,
      ].join("\n");
      phase = "agent turn";
      const response = await agent.prompt(
        sessionId,
        [{ type: "text", text }],
        (update) => output.accept(update),
      );
      signal.throwIfAborted();
      if (!allowed()) return unavailable();
      const final = stripReactionDirectives(output.text).trim();
      const report = monitor
        ? /^\[routine\]\n([\s\S]+)$/.exec(final)?.[1].trim()
        : undefined;
      const metadata = { sessionId, usage: response.usage };
      if (refused || output.denied)
        return {
          ...metadata,
          error: withNotice("Scheduled tool permission denied."),
        };
      if (response.stopReason !== "end_turn")
        return {
          ...metadata,
          error: withNotice(
            `Agent stopped before completing the turn: ${
              [
                "max_tokens",
                "max_turn_requests",
                "refusal",
                "cancelled",
              ].includes(response.stopReason)
                ? response.stopReason
                : "unknown stop reason"
            }.`,
          ),
        };
      const routine = !!report && report !== "NOTHING";
      const raw = routine ? report : final;
      if (!raw)
        return {
          ...metadata,
          error: withNotice(
            output.lastFailedTool
              ? output.lastFailedTool === "other"
                ? "Agent returned no final response after a failed tool call."
                : `Agent returned no final response after a failed ${output.lastFailedTool} tool call.`
              : "Empty agent response",
          ),
        };
      if (raw === "NOTHING") return { ...metadata, result: raw };
      if (raw === text.trim() || raw === run.text.trim())
        return {
          ...metadata,
          error: withNotice(
            "Agent repeated the task instead of providing a result.",
          ),
        };
      if (containsCredential(raw))
        return {
          ...metadata,
          result: "Report omitted because it contained credentials.",
        };
      return {
        ...metadata,
        routine: routine && !notice,
        result: raw,
      };
    } catch (error) {
      if (controller.signal.aborted)
        return {
          sessionId,
          ...(controller.signal.reason instanceof AgentTimeout
            ? {
                error: withNotice(
                  `Agent task timed out after ${timeoutMinutes} min.${output.lastToolTiming()}`,
                ),
              }
            : unavailable()),
        };
      const cause =
        !agent && error instanceof Error && error.cause ? error.cause : error;
      const reason =
        cause instanceof AgentTimeout ||
        (cause instanceof SessionSetupError &&
          cause.message === "Agent session setup timed out.")
          ? "request timed out"
          : cause instanceof ChoiceError
            ? "requested model or effort could not be applied"
            : cause instanceof AgentSessionError
              ? cause.reason
              : cause instanceof SessionSetupError && phase === "MCP setup"
                ? "could not prepare the configured MCP tools"
                : cause instanceof Error &&
                    cause.message === "Agent resource not found."
                  ? "resource not found"
                  : acpFailureReason(cause);
      return {
        sessionId,
        error: withNotice(
          cause instanceof AgentExited
            ? "Agent exited before completing the task."
            : `Agent failed during ${phase}: ${reason}.`,
        ),
      };
    } finally {
      clearTimeout(deadline);
      await agent?.close();
      this.taskAbort = undefined;
    }
  }
}
