import type * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAgent, AgentExited } from "../agents/acp.js";
import { SessionSetupError } from "../agents/options.js";
import type { Channel, InboundMessage, Logger } from "../channels/channel.js";
import { cronMenu, pruneCronMenus } from "../channels/telegram-crons.js";
import type { BotConfig } from "../config.js";
import type { AutomaticMemory } from "../memory/automatic.js";
import { ScheduledOutput } from "../schedule/agent-output.js";
import {
  claimAgentRun,
  cronCommand,
  digest,
  enqueueDue,
  finishAgentRun,
  markRunUncertain,
  openScheduler,
  ScheduleError,
  whatsappCronCommand,
  type AgentRun,
  type Schedule,
} from "../schedule/schedules.js";
import { ReportGuard } from "../schedule/unverified.js";
import type { Store } from "../store.js";
import { denyPermission } from "./approvals.js";
import { scheduleNamespace } from "./outbox.js";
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
  flush(): Promise<void>;
  chat(message: InboundMessage): ChatState;
  say(chat: ChatState, text: string): number;
}

export class ScheduleController {
  // Bounded, relay-local and never written to the menu, history or outbox.
  private reports = new Map<
    number,
    {
      chat: string;
      owner: string;
      body: string;
      expires: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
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

  abortTask() {
    this.taskAbort?.abort();
  }

  reportOwner(chat: string) {
    if (
      this.host.isStopped() ||
      !this.host.allowedTelegramUser(chat) ||
      !this.host.channel.telegramBotId
    )
      return;
    try {
      const row = this.host.store.get<{
        revision: number;
        enabled: number;
        id: number;
      }>(
        "SELECT id,revision,enabled FROM memory_owners WHERE bot=? AND channel='telegram' AND chat_id=? AND sender_id=?",
        this.host.bot.name,
        chat,
        chat,
      );
      if (!row || row.enabled === 1)
        return `${this.host.channel.telegramBotId}:${row?.id ?? 0}:${row?.revision ?? 0}`;
    } catch {
      /* No disclosure on storage failure. */
    }
  }

  discardReports(chat?: string) {
    for (const [id, value] of this.reports)
      if (!chat || value.chat === chat) {
        clearTimeout(value.timer);
        this.reports.delete(id);
      }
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
      this.releaseScheduler = openScheduler(this.host.store, this.scheduleBot);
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
    this.discardReports();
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
      (id) => {
        const value = this.reports.get(id);
        if (
          value &&
          authorized() &&
          value.chat === message.chatId &&
          value.expires > this.host.now() &&
          value.owner === this.reportOwner(message.chatId)
        )
          return value.body;
      },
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
      reply = this.host.isWhatsApp()
        ? whatsappCronCommand(
            this.host.store,
            { ...scope, bot: this.scheduleBot },
            args,
            now,
          )
        : cronCommand(this.host.store.db, scope, args, now);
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
            });
            const report = !("result" in outcome)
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
            const run = claimAgentRun(
              this.host.store,
              this.scheduleBot,
              this.host.now(),
            );
            if (!run) break;
            const owner = this.reportOwner(run.chat_id);
            const outcome = await this.executeTask(run);
            const body =
              "unverified" in outcome &&
              owner &&
              owner === this.reportOwner(run.chat_id) &&
              this.reports.size < 64
                ? outcome.unverified
                : undefined;
            const completedAt = this.host.now();
            // Retry only the guarded transaction, never the agent or its tools.
            for (let attempt = 1; attempt <= 2; attempt++) {
              try {
                const saved = finishAgentRun(
                  this.host.store,
                  this.scheduleBot,
                  run,
                  completedAt,
                  { ...outcome, hasPrivateReport: !!body },
                );
                if (saved && body && owner) {
                  const ttl = 15 * 60_000;
                  const timer = setTimeout(
                    () => this.reports.delete(run.id),
                    ttl,
                  );
                  timer.unref();
                  this.reports.set(run.id, {
                    chat: run.chat_id,
                    owner,
                    body,
                    expires: completedAt + ttl,
                    timer,
                  });
                }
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

  private async executeTask(run: Omit<AgentRun, "id">) {
    const allowed = () =>
      !this.host.isStopped() && this.host.allowedSchedule(run.chat_id);
    const denied = {
      error: "Task stopped or private chat no longer authorized.",
    };
    if (!allowed()) return denied;
    const controller = new AbortController();
    this.taskAbort = controller;
    const deadline = setTimeout(() => controller.abort(), 15 * 60_000);
    let sessionId: string | undefined;
    let agent: AcpAgent | undefined;
    let notice: string | undefined;
    const withNotice = (message: string) =>
      notice ? notice + "\n\n" + message : message;
    const output = new ScheduledOutput();
    try {
      agent = await AcpAgent.start({
        ...this.host.agentProcess(),
        // Never forward adapter diagnostics, which may contain the prompt.
        log: { info() {}, warn() {}, error() {} },
        signal: controller.signal,
        onPermission: async (request) => {
          output.denied = true;
          return denyPermission(request);
        },
        choices: {
          model: run.model ?? this.host.bot.agent.model,
          effort: run.effort ?? this.host.bot.agent.effort,
        },
        sessionTimeoutMs: 120_000,
      });
      if (!allowed()) return denied;
      // An OAuth refresh may be shared by other sessions. Stop waiting for
      // it on cancellation without cancelling the other callers' refresh.
      const { signal } = controller;
      signal.throwIfAborted();
      const resolved = await Promise.race([
        this.host.mcpServers(agent, undefined, signal),
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
      signal.throwIfAborted();
      if (!allowed()) return denied;
      notice = resolved.notice;
      ({ sessionId } = await agent.newSession(
        this.host.bot.agent.cwd,
        resolved.servers,
      ));
      if (!allowed()) return denied;
      // Read-only: the cron prompt is never captured as the owner's words.
      const context = !this.host.isTelegram()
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
          this.host.soulBlock(),
        "Execute this scheduled task now. Return only the finished result for this chat. Do not repeat the prompt, schedule more work or send messages yourself.",
        instruction,
        ...(monitor
          ? [
              "Only for a successful, routine monitoring status, put [routine] alone on the first line before the report. Identical reports may be suppressed. Never mark alerts, changes, errors, incomplete checks or reminders.",
            ]
          : []),
        "",
        run.text,
      ].join("\n");
      output.setAdapter(agent.info);
      const guard =
        this.host.isTelegram() &&
        agent.info?.name === "@agentclientprotocol/claude-agent-acp" &&
        agent.info.version === "0.118.1"
          ? new ReportGuard()
          : undefined;
      const response = await agent.prompt(
        sessionId,
        [{ type: "text", text }],
        (update) => {
          output.accept(update);
          guard?.accept(update);
        },
      );
      if (!allowed()) return denied;
      const final = output.text.trim();
      const report =
        monitor && !notice && output.canBeSilent
          ? /^\[routine\]\n([\s\S]+)$/.exec(final)?.[1].trim()
          : undefined;
      const routine = !!report && report !== "NOTHING";
      const metadata = { sessionId, usage: response.usage, routine };
      if (response.stopReason !== "end_turn")
        return {
          ...metadata,
          error: withNotice("Agent stopped: " + response.stopReason),
        };
      const raw = routine ? report : final;
      // Normalize only for failure detection. Never rewrite a substantive report.
      // A final message cannot override incomplete or failed tool evidence.
      const toolDiagnostic = output.diagnostic;
      if (toolDiagnostic)
        return {
          ...metadata,
          error: withNotice(toolDiagnostic),
          toolDiagnostic,
          unverified:
            !notice && !output.denied
              ? guard?.report(run.text, final, text)
              : undefined,
        };
      if (notice) return { ...metadata, error: notice };
      if (raw !== "NOTHING" && (raw === text.trim() || raw === run.text.trim()))
        return {
          ...metadata,
          error: "Agent repeated the task instead of providing a result.",
        };
      return {
        ...metadata,
        result:
          output.mayHaveExternalEffects && raw && raw !== "NOTHING"
            ? "Agent report (external effects unverified)\n\n" + raw
            : raw,
      };
    } catch (error) {
      if (controller.signal.aborted)
        return {
          sessionId,
          error: withNotice(
            this.host.isStopped()
              ? "Task interrupted during shutdown."
              : "Agent task timed out.",
          ),
        };
      return {
        sessionId,
        error: withNotice(
          error instanceof SessionSetupError
            ? error.message
            : error instanceof AgentExited
              ? "Agent exited before completing the task."
              : "Could not run the task. Check the agent and its configuration.",
        ),
      };
    } finally {
      clearTimeout(deadline);
      await agent?.close();
      this.taskAbort = undefined;
    }
  }
}
