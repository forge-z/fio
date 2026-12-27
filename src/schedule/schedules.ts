import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CronExpressionParser } from "cron-parser";
import type { Choices } from "../agents/options.js";
import { transaction, type Store } from "../store.js";
import { planWindow, spendSlots, type WindowPlan } from "./daily-window.js";

export const MAX_TEXT = 1000;
export const MAX_MINUTES = 525600;
const MAX_ACTIVE = 20;

export interface Scope {
  bot: string;
  chat_id: string;
  timezone: string;
}
export type Timing = { afterMinutes: number } | { cron: string };
export interface Schedule {
  id: number;
  chat_id: string;
  text: string;
  cron: string | null;
  timezone: string | null;
  next_run: number;
  paused: number;
  kind: "agent" | "reminder";
  model: string | null;
  effort: string | null;
  window?: WindowPlan & { botId: string; approved: number; pending?: number };
}

// Older schedulers must never pick up an approved window as a one-shot.
const windowBot = (bot: string) => `window:${bot}`;

export class ScheduleError extends Error {}
export function validateAgent(choices: Choices) {
  for (const key of ["model", "effort"] as const) {
    const value = choices[key];
    if (
      value !== undefined &&
      (typeof value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value))
    )
      throw new ScheduleError(`Invalid ${key} ID.`);
  }
}

export function digest(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function nextCron(cron: string, timezone: string, now: number) {
  // pi-bot's five-field guard. Exclude parser extensions (including
  // random H) without rejecting named months or weekdays like THU.
  if (
    cron.length > 200 ||
    cron.split(/\s+/).length !== 5 ||
    /[?#()HL]/i.test(cron.replace(/\b[a-z]{3}\b/gi, ""))
  )
    throw new ScheduleError("Use a standard five-field cron expression.");
  try {
    if (
      typeof timezone !== "string" ||
      timezone.length > 100 ||
      !/^[A-Za-z]/.test(timezone)
    )
      throw new Error();
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new ScheduleError("Invalid IANA timezone.");
  }
  try {
    return CronExpressionParser.parse(cron, {
      tz: timezone,
      currentDate: new Date(now),
    })
      .next()
      .getTime();
  } catch {
    throw new ScheduleError("Invalid cron expression.");
  }
}

function describe(row: Schedule) {
  const when = new Date(row.next_run).toISOString();
  const repeat = row.window
    ? `${row.window.notices ? "watch" : "window"} ${row.window.clock} ${row.timezone} · ${row.window.slots.length} left`
    : row.cron
      ? `${row.cron} ${row.timezone}`
      : "once";
  const preview = row.text.replace(/\s+/g, " ").slice(0, 80);
  return `#${row.id} ${row.kind === "agent" ? "agent · " : ""}${row.paused ? "paused · " : ""}${repeat} · ${when} · ${preview}${row.text.length > 80 ? "…" : ""}`;
}

/** Called inside a write transaction. The target is never a tool argument. */
export function scheduleAction(
  db: DatabaseSync,
  scope: Scope,
  name: string,
  args: Record<string, unknown>,
  now: number,
) {
  const { bot, chat_id } = scope;
  function only(...keys: string[]) {
    if (Object.keys(args).some((key) => !keys.includes(key)))
      throw new ScheduleError("Unsupported schedule arguments.");
  }
  if (name === "schedule_cancel") {
    only("id");
    const id = args.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
      throw new ScheduleError("Use a positive schedule ID.");
    if (
      !db
        .prepare(
          "DELETE FROM schedules WHERE bot IN (?,?) AND chat_id=? AND id=?",
        )
        .run(bot, windowBot(bot), chat_id, id).changes
    )
      throw new ScheduleError("Schedule not found in this chat.");
    return `Cancelled #${id}. Queued tasks may still run and queued messages may still arrive.`;
  }
  if (name === "schedule_list") {
    only();
    return (
      readSchedules(db, scope).map(describe).join("\n") ||
      "No schedules in this chat."
    );
  }
  if (name === "schedule_agent_create") {
    only(
      "prompt",
      "model",
      "effort",
      ...(args.afterMinutes !== undefined
        ? ["afterMinutes"]
        : ["cron", "timezone"]),
    );
    const agent = { model: args.model, effort: args.effort } as Choices;
    return (
      "Scheduled " +
      describe(insertSchedule(db, scope, args.prompt, args, now, agent))
    );
  }
  if (name !== "schedule_create")
    throw new ScheduleError("Unknown scheduling tool.");
  if (args.afterMinutes !== undefined) only("text", "afterMinutes");
  else only("text", "cron", "timezone");
  return (
    "Scheduled " + describe(insertSchedule(db, scope, args.text, args, now))
  );
}

function readSchedules(db: DatabaseSync, scope: Scope) {
  const rows = db
    .prepare(
      `SELECT id,chat_id,text,cron,timezone,next_run,paused,kind,model,effort,window_json
     FROM schedules WHERE bot IN (?,?) AND chat_id=? ORDER BY next_run,id`,
    )
    .all(
      scope.bot,
      windowBot(scope.bot),
      scope.chat_id,
    ) as unknown as (Schedule & { window_json: string | null })[];
  return rows.map(({ window_json, ...row }): Schedule =>
    window_json ? { ...row, window: JSON.parse(window_json) } : row,
  );
}

export function validateText(text: unknown): asserts text is string {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_TEXT ||
    text.includes("\0")
  )
    throw new ScheduleError(`Use 1–${MAX_TEXT} characters of literal text.`);
}

function resolveTiming(
  scope: Scope,
  args: Record<string, unknown>,
  now: number,
) {
  const { afterMinutes } = args;
  let next_run: number;
  let cron: string | null = null;
  let timezone: string | null = null;
  if (afterMinutes !== undefined) {
    if (
      typeof afterMinutes !== "number" ||
      !Number.isInteger(afterMinutes) ||
      afterMinutes < 1 ||
      afterMinutes > MAX_MINUTES
    )
      throw new ScheduleError(`Use 1–${MAX_MINUTES} whole minutes.`);
    next_run = now + afterMinutes * 60000;
  } else {
    if (
      typeof args.cron !== "string" ||
      (args.timezone !== undefined && typeof args.timezone !== "string")
    )
      throw new ScheduleError(
        "Use afterMinutes or a five-field cron and an optional IANA timezone.",
      );
    cron = args.cron.trim().replace(/\s+/g, " ");
    timezone = args.timezone ?? scope.timezone;
    next_run = nextCron(cron, timezone, now);
  }
  return { cron, timezone, next_run };
}

function insertSchedule(
  db: DatabaseSync,
  scope: Scope,
  text: unknown,
  args: Record<string, unknown>,
  now: number,
  agent?: Choices,
): Schedule {
  validateText(text);
  if (agent) validateAgent(agent);
  const kind = agent ? "agent" : "reminder";
  const model = agent?.model ?? null,
    effort = agent?.effort ?? null;
  const { bot, chat_id } = scope;
  const { cron, timezone, next_run } = resolveTiming(scope, args, now);
  const count = db
    .prepare(
      "SELECT count(*) AS n FROM schedules WHERE bot IN (?,?) AND chat_id=?",
    )
    .get(bot, windowBot(bot), chat_id)!;
  if (Number(count.n) >= MAX_ACTIVE)
    throw new ScheduleError(
      `Limit of ${MAX_ACTIVE} schedules. Cancel one first.`,
    );
  const id = Number(
    db
      .prepare(
        "INSERT INTO schedules(bot,chat_id,text,cron,timezone,next_run,kind,model,effort) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(bot, chat_id, text, cron, timezone, next_run, kind, model, effort)
      .lastInsertRowid,
  );
  return {
    id,
    chat_id,
    text,
    cron,
    timezone,
    next_run,
    paused: 0,
    kind,
    model,
    effort,
  };
}

// Menu mutations share the caller's write transaction with the menu state.
export function listSchedules(store: Store, scope: Scope) {
  return readSchedules(store.db, scope);
}

export function createSchedule(
  store: Store,
  scope: Scope,
  text: string,
  timing: Timing,
  now: number,
  agent?: Choices,
) {
  return insertSchedule(store.db, scope, text, timing, now, agent);
}

function findSchedule(store: Store, scope: Scope, id: number) {
  const row = listSchedules(store, scope).find((row) => row.id === id);
  if (!row) throw new ScheduleError("Schedule not found in this chat.");
  return row;
}

export function updateSchedule(
  store: Store,
  scope: Scope,
  id: number,
  change:
    | { text: string }
    | { timing: Timing }
    | { paused: boolean }
    | { agent: Choices },
  now: number,
): Schedule {
  const row = findSchedule(store, scope, id);
  if (row.window)
    throw new ScheduleError("Delete and approve a new window instead.");
  if ("agent" in change) {
    validateAgent(change.agent);
    row.kind = "agent";
    row.model = change.agent.model ?? null;
    row.effort = change.agent.effort ?? null;
  } else if ("text" in change) {
    validateText(change.text);
    row.text = change.text;
  } else if ("timing" in change) {
    Object.assign(row, resolveTiming(scope, change.timing, now));
  } else {
    if (row.paused && !change.paused) {
      if (row.cron) row.next_run = nextCron(row.cron, row.timezone!, now);
      else if (row.next_run <= now)
        throw new ScheduleError(
          `Edit the time before resuming this overdue ${row.kind === "agent" ? "agent task" : "reminder"}.`,
        );
    }
    row.paused = Number(change.paused);
  }
  store.run(
    "UPDATE schedules SET text=?,cron=?,timezone=?,next_run=?,paused=?,kind=?,model=?,effort=? WHERE bot=? AND chat_id=? AND id=?",
    row.text,
    row.cron,
    row.timezone,
    row.next_run,
    row.paused,
    row.kind,
    row.model,
    row.effort,
    scope.bot,
    scope.chat_id,
    id,
  );
  return row;
}

function outstanding(store: Store, bot: string, row: Schedule) {
  return (
    store.get(
      "SELECT 1 FROM agent_runs WHERE schedule_id=? AND state IN ('queued','running')",
      row.id,
    ) ||
    store.get(
      "SELECT 1 FROM outbox WHERE bot=? AND chat_id=? AND schedule_id=? AND state IN ('pending','sending')",
      bot,
      row.chat_id,
      row.id,
    )
  );
}

function queueOccurrence(
  store: Store,
  bot: string,
  row: Schedule,
  now: number,
  trigger: "manual" | "scheduled",
) {
  if (row.kind === "reminder") {
    store.enqueue(bot, row.chat_id, row.text, undefined, now, row.id);
    return;
  }
  store.run(
    `INSERT INTO agent_runs(id,bot,chat_id,schedule_id,text,model,effort,trigger,created_at,updated_at)
     VALUES(max(
       coalesce((SELECT max(id) FROM agent_runs),0),
       coalesce((SELECT max(agent_run_id) FROM outbox WHERE agent_run_id IS NOT NULL),0)
     )+1,?,?,?,?,?,?,?,?,?)`,
    bot,
    row.chat_id,
    row.id,
    row.text,
    row.model,
    row.effort,
    trigger,
    now,
    now,
  );
}

export type AgentRun = Pick<
  Schedule,
  "chat_id" | "text" | "model" | "effort"
> & {
  id: number;
  schedule_id: number;
  timeout_minutes: number | null;
  windowBotId?: string;
};

export class SchedulerBusy extends Error {}

// Only one Telegram relay owns recovery for this bot. A separate empty
// SQLite file holds the OS lock without blocking writes to the main database.
// Closing the connection or losing the process releases it automatically.
export function openScheduler(
  store: Store,
  bot: string,
  telegram?: { botId?: string; allowed: (id: string) => boolean },
) {
  const lock = new DatabaseSync(
    store.file === ":memory:"
      ? ":memory:"
      : store.file + ".scheduler-" + digest(bot),
  );
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5)
        throw new SchedulerBusy("Telegram scheduler is busy.");
      throw error;
    }
    transaction(store.db, () => {
      if (telegram)
        prepareWindows(store, bot, telegram.botId, telegram.allowed);
      store.run(
        "UPDATE agent_runs SET state='uncertain', error='Interrupted while running' WHERE bot=? AND state='running'",
        bot,
      );
      store.run(
        "UPDATE outbox SET state='uncertain', result='interrupted while sending' WHERE bot=? AND schedule_id IS NOT NULL AND state='sending'",
        bot,
      );
    });
  } catch (cause) {
    lock.close();
    if (cause instanceof SchedulerBusy) throw cause;
    throw new Error("Cannot acquire or recover the Telegram scheduler.", {
      cause,
    });
  }
  return () => lock.close();
}

export function claimAgentRun(
  store: Store,
  bot: string,
  now: number,
  timeoutMinutes?: import("../config.js").SmartCronTimeouts,
) {
  const botDefault =
    typeof timeoutMinutes === "number"
      ? timeoutMinutes
      : (timeoutMinutes?.default ?? null);
  const overrides =
    typeof timeoutMinutes === "object" && timeoutMinutes !== null
      ? timeoutMinutes
      : {};
  return store.get<AgentRun>(
    `UPDATE agent_runs SET state='running',updated_at=?,
       timeout_minutes=COALESCE(json_extract(?, '$."' || schedule_id || '"'), ?)
     WHERE id=(SELECT id FROM agent_runs WHERE bot=? AND state='queued' ORDER BY id LIMIT 1)
     RETURNING id,schedule_id,chat_id,text,model,effort,timeout_minutes`,
    now,
    JSON.stringify(overrides),
    botDefault,
    bot,
  );
}

export function markRunUncertain(
  store: Store,
  bot: string,
  id: number,
  now: number,
) {
  store.run(
    `UPDATE agent_runs SET state='uncertain',duration_ms=max(0,?-updated_at),updated_at=?,
      error='Could not persist task result' WHERE bot=? AND id=? AND state='running'`,
    now,
    now,
    bot,
    id,
  );
}

export interface AgentRunOutcome {
  result?: string;
  routine?: boolean;
  error?: string;
  interrupted?: boolean;
  usage?: object;
  sessionId?: string;
}

export function finishAgentRun(
  store: Store,
  bot: string,
  run: AgentRun,
  now: number,
  outcome: AgentRunOutcome,
) {
  const result = outcome.result?.trim() ?? "";
  const error =
    outcome.error !== undefined
      ? outcome.error || "Agent task failed"
      : result
        ? null
        : "Empty agent response";
  const state = outcome.interrupted
    ? "uncertain"
    : error
      ? "failed"
      : result === "NOTHING"
        ? "silent"
        : "succeeded";
  return transaction(store.db, () => {
    // Compare only the last non-duplicate run. Alerts, failed deliveries,
    // manual runs and changed task definitions all break the chain.
    const routine = state === "succeeded" && outcome.routine === true;
    const previous = routine
      ? store.get<{ receipt: string | null }>(
          `SELECT o.result AS receipt FROM agent_runs current
       JOIN agent_runs previous ON previous.id=(
         SELECT id FROM agent_runs WHERE schedule_id=current.schedule_id
           AND id<current.id AND state!='duplicate' ORDER BY id DESC LIMIT 1)
       JOIN outbox o ON o.agent_run_id=previous.id AND o.bot=current.bot
         AND o.chat_id=current.chat_id AND o.schedule_id=current.schedule_id
       WHERE current.id=? AND current.trigger='scheduled' AND previous.trigger='scheduled'
         AND previous.bot=current.bot AND previous.chat_id=current.chat_id
         AND previous.text=current.text AND previous.model IS current.model AND previous.effort IS current.effort
         AND previous.state='succeeded' AND previous.routine=1 AND previous.result=?
         AND o.state='sent'`,
          run.id,
          result,
        )
      : undefined;
    const duplicate =
      previous?.receipt &&
      /^[1-9]\d*$/.test(previous.receipt) &&
      Number.isSafeInteger(Number(previous.receipt));
    const finished = store.run(
      `UPDATE agent_runs SET state=?,routine=?,duration_ms=max(0,?-updated_at),updated_at=?,result=?,error=?,usage=?,session_id=?
       WHERE id=? AND bot=? AND chat_id=? AND schedule_id=? AND state='running'`,
      duplicate ? "duplicate" : state,
      Number(routine),
      now,
      now,
      state === "succeeded" ? result : null,
      error,
      outcome.usage ? JSON.stringify(outcome.usage) : null,
      outcome.sessionId ?? null,
      run.id,
      bot,
      run.chat_id,
      run.schedule_id,
    );
    if (!finished.changes) return false;
    if (!duplicate && state !== "silent" && state !== "uncertain") {
      const text =
        state === "failed"
          ? `Agent task #${run.schedule_id} failed. Check /crons history.`
          : result;
      const delivery = store.enqueue(
        bot,
        run.chat_id,
        text,
        undefined,
        now,
        run.schedule_id,
      );
      store.run(
        "UPDATE outbox SET agent_run_id=?,window_bot_id=? WHERE id=?",
        run.id,
        run.windowBotId ?? null,
        delivery,
      );
    }
    return true;
  });
}

export function forgetUnverifiedReports(
  store: Store,
  bot: string,
  chat: string,
) {
  transaction(store.db, () => {
    store.run(
      `UPDATE outbox SET text=? WHERE bot=? AND chat_id=? AND agent_run_id IN
       (SELECT id FROM agent_runs WHERE bot=? AND chat_id=? AND state='unverified')`,
      "⚠️ Some operations failed or returned incomplete results. The unverified report was withheld for privacy or safety.",
      bot,
      chat,
      bot,
      chat,
    );
    store.run(
      "UPDATE agent_runs SET result=NULL WHERE bot=? AND chat_id=? AND state='unverified'",
      bot,
      chat,
    );
  });
}

export function runScheduleNow(
  store: Store,
  scope: Scope,
  id: number,
  now: number,
) {
  const row = findSchedule(store, scope, id);
  if (row.window) throw new ScheduleError("Windows cannot be run manually.");
  if (!row.paused && row.next_run <= now)
    throw new ScheduleError(
      row.kind === "agent"
        ? "This agent task is already due."
        : "This reminder is already due.",
    );
  if (outstanding(store, scope.bot, row))
    throw new ScheduleError(
      row.kind === "agent"
        ? "A run or delivery is already queued or in progress."
        : "A delivery is already queued.",
    );
  queueOccurrence(store, scope.bot, row, now, "manual");
}

interface DeliveryHistory {
  state: string;
  created_at: number;
  updated_at: number;
}
interface AgentHistory extends DeliveryHistory {
  run_id: number;
  delivery: string | null;
  schedule_id: number;
  trigger: "manual" | "scheduled";
  duration_ms: number | null;
  result: string | null;
  error: string | null;
  usage: string | null;
  session_id: string | null;
}

export function recentAgentHistory(store: Store, scope: Scope, id?: number) {
  return store.all<AgentHistory>(
    `SELECT r.id AS run_id,r.schedule_id,r.state,r.trigger,r.created_at,r.updated_at,r.duration_ms,
            r.result,r.error,r.usage,r.session_id,o.state AS delivery
     FROM agent_runs r LEFT JOIN outbox o ON o.agent_run_id=r.id AND o.bot=r.bot
       AND o.chat_id=r.chat_id AND o.schedule_id=r.schedule_id
     WHERE r.bot=? AND r.chat_id=? ${id === undefined ? "" : "AND r.schedule_id=?"}
     ORDER BY r.id DESC LIMIT 8`,
    scope.bot,
    scope.chat_id,
    ...(id === undefined ? [] : [id]),
  );
}

export function scheduleHistory(
  store: Store,
  scope: Scope,
  id: number,
): (DeliveryHistory & Partial<AgentHistory>)[] {
  const deliveries = store.all<DeliveryHistory>(
    "SELECT state,created_at,updated_at FROM outbox WHERE bot=? AND chat_id=? AND schedule_id=? AND agent_run_id IS NULL ORDER BY created_at DESC,id DESC LIMIT 8",
    scope.bot,
    scope.chat_id,
    id,
  );
  return [...recentAgentHistory(store, scope, id), ...deliveries]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 8);
}

const usage = [
  "/crons once 10 <text>",
  "/crons cron America/Sao_Paulo 0 9 * * MON-FRI | Bom dia",
  "/crons cancel <id>",
  "Delays are in minutes. Next delivery times are in UTC.",
].join("\n");

export function cronCommand(
  db: DatabaseSync,
  scope: Scope,
  input: string,
  now: number,
  invalid = usage,
) {
  const run = (action: string, args: Record<string, unknown>) =>
    transaction(db, () =>
      scheduleAction(db, scope, "schedule_" + action, args, now),
    );
  if (!input || /^list$/i.test(input)) return run("list", {}) + "\n\n" + usage;
  const once = /^once\s+(\d+)\s+(.+)$/is.exec(input);
  if (once)
    return run("create", { afterMinutes: Number(once[1]), text: once[2] });
  const cron = /^cron\s+(\S+)\s+([^|]+)\|\s*(.+)$/is.exec(input);
  if (cron)
    return run("create", { timezone: cron[1], cron: cron[2], text: cron[3] });
  const cancel = /^cancel\s+#?(\d+)$/i.exec(input);
  if (cancel) return run("cancel", { id: Number(cancel[1]) });
  return invalid;
}

/** Claim under the same lock as cancellation. A crash leaves either the
 * schedule or its queued occurrence. Never walk missed cron intervals. */
export function enqueueDue(
  store: Store,
  bot: string,
  now: number,
  allowed: (id: string) => boolean,
) {
  if (
    !store.get(
      "SELECT 1 FROM schedules WHERE bot=? AND paused=0 AND next_run<=?",
      bot,
      now,
    )
  )
    return;
  transaction(store.db, () => {
    const due = store.all<Schedule>(
      "SELECT * FROM schedules WHERE bot=? AND paused=0 AND next_run<=? ORDER BY next_run,id",
      bot,
      now,
    );
    for (const row of due) {
      const authorized = allowed(row.chat_id);
      if (authorized) {
        if (!outstanding(store, bot, row))
          queueOccurrence(store, bot, row, now, "scheduled");
        // Coalesce recurring runs, but a manual send cannot consume a one-shot.
        else if (!row.cron) continue;
      }
      if (row.cron && authorized)
        store.run(
          "UPDATE schedules SET next_run=? WHERE id=?",
          nextCron(row.cron, row.timezone!, now),
          row.id,
        );
      else store.run("DELETE FROM schedules WHERE id=?", row.id);
    }
  });
}

function whatsappSchedule(row: Schedule, defaultZone: string) {
  const timeZone = row.timezone ?? defaultZone;
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(row.next_run);
  const chars = Array.from(row.text.replace(/\s+/g, " ").trim());
  const preview = chars.slice(0, 60).join("") + (chars.length > 60 ? "…" : "");
  const label = row.kind === "agent" ? "Agent · " : "";
  return `#${row.id} ${label}${preview}\n${row.paused ? "Paused ·" : "Next:"} ${when} (${timeZone})`;
}

/** Text equivalent of the private schedule card. IDs always resolve in scope. */
export function whatsappCronCommand(
  store: Store,
  scope: Scope,
  input: string,
  now: number,
) {
  if (!input || /^list$/i.test(input))
    return (
      readSchedules(store.db, scope)
        .map((row) => whatsappSchedule(row, scope.timezone))
        .join("\n\n") || "No schedules in this chat."
    );
  if (/^help$/i.test(input))
    return [
      usage.replace(
        "Next delivery times are in UTC.",
        "Confirmations use UTC. Lists show local times.",
      ),
      "/crons agent once 10 <prompt> | agent cron UTC 0 9 * * * | <prompt>",
      "/crons pause|resume|run|history <id>",
      "/crons edit <id> <text> | time <id> <minutes>",
      "/crons history - recent agent runs",
    ].join("\n");
  const invalid = "Invalid schedule command. See /crons help.";
  if (/^(once|cron|cancel)\s/i.test(input))
    return cronCommand(store.db, scope, input, now, invalid);
  const once = /^agent\s+once\s+(\d+)\s+(.+)$/is.exec(input);
  const cron = /^agent\s+cron\s+(\S+)\s+([^|]+)\|\s*(.+)$/is.exec(input);
  const history = /^history(?:\s+#?(\d+))?$/i.exec(input);
  if (history) {
    const rows = history[1]
      ? scheduleHistory(store, scope, Number(history[1]))
      : recentAgentHistory(store, scope);
    return (
      rows
        .map((row) => {
          const detail =
            row.state === "failed"
              ? row.error
              : row.state === "succeeded" || row.state === "unverified"
                ? row.result
                : undefined;
          const preview = detail?.slice(0, 240).replace(/[\uD800-\uDBFF]$/, "");
          return `#${row.schedule_id ?? history[1]} · ${new Date(row.created_at).toISOString()} · ${row.state}${row.delivery ? " · " + row.delivery : ""}${preview ? " · " + preview : ""}`;
        })
        .join("\n") || "No runs in this chat."
    );
  }
  return transaction(store.db, () => {
    if (once || cron)
      return scheduleAction(
        store.db,
        scope,
        "schedule_agent_create",
        once
          ? { afterMinutes: Number(once[1]), prompt: once[2] }
          : { timezone: cron![1], cron: cron![2], prompt: cron![3] },
        now,
      );
    const edit = /^(?:edit|time)\s+#?(\d+)\s+(.+)$/is.exec(input);
    if (edit) {
      const change = /^edit/i.test(input)
        ? { text: edit[2]! }
        : { timing: { afterMinutes: Number(edit[2]) } };
      return describe(
        updateSchedule(store, scope, Number(edit[1]), change, now),
      );
    }
    const action = /^(pause|resume|run)\s+#?(\d+)$/i.exec(input);
    if (!action) return invalid;
    const id = Number(action[2]);
    if (action[1]!.toLowerCase() === "run") {
      runScheduleNow(store, scope, id, now);
      return `Queued #${id}.`;
    }
    return describe(
      updateSchedule(
        store,
        scope,
        id,
        { paused: action[1]!.toLowerCase() === "pause" },
        now,
      ),
    );
  });
}

export const deliveryNotice =
  "A scheduled delivery in this chat failed or is uncertain. Check History in /crons and the destination before retrying.";

// Only the private menu calls this, inside the transaction that consumes its
// one-use review button. Never accept a model-supplied target or plan.
export function approveWindow(
  store: Store,
  scope: Scope,
  botId: string,
  plan: WindowPlan,
  text: string,
  now: number,
) {
  if (!botId || !(plan.slots[0] > now) || now >= plan.expires)
    throw new ScheduleError("First slot passed. Review a new window.");
  const existing = listSchedules(store, scope);
  if (existing.length >= MAX_ACTIVE)
    throw new ScheduleError(
      `Limit of ${MAX_ACTIVE} schedules. Cancel one first.`,
    );
  const watch = plan.notices !== undefined;
  const fresh = planWindow(
    plan.clock,
    plan.slots.length,
    scope.timezone,
    now,
    watch,
  );
  if (!fresh || JSON.stringify(fresh) !== JSON.stringify(plan))
    throw new ScheduleError("Window changed. Review a new window.");
  if (watch && existing.some((row) => row.window?.notices))
    throw new ScheduleError("Only one delivery watch per chat.");
  validateText(text);
  const id = store.run(
    `INSERT INTO schedules(bot,chat_id,text,timezone,next_run,kind,window_json) VALUES(?,?,?,?,?,?,?)`,
    windowBot(scope.bot),
    scope.chat_id,
    watch ? deliveryNotice : text,
    scope.timezone,
    plan.slots[0],
    watch ? "reminder" : "agent",
    JSON.stringify({ ...plan, botId, approved: now }),
  ).lastInsertRowid;
  return findSchedule(store, scope, Number(id));
}

export function pauseWindow(
  store: Store,
  scope: Scope,
  id: number,
  paused: boolean,
  now: number,
) {
  const row = findSchedule(store, scope, id);
  const plan = row.window;
  if (!plan || Boolean(row.paused) === paused)
    throw new ScheduleError("Window changed. Review it again.");
  if (!paused && row.next_run <= now)
    throw new ScheduleError("Slot passed. Delete and review a new window.");
  delete plan.pending;
  plan.approved = now;
  store.run(
    "UPDATE schedules SET window_json=?,paused=? WHERE bot=? AND chat_id=? AND id=?",
    JSON.stringify(plan),
    Number(paused),
    windowBot(scope.bot),
    scope.chat_id,
    row.id,
  );
  return findSchedule(store, scope, row.id);
}

function prepareWindows(
  store: Store,
  bot: string,
  botId: string | undefined,
  allowed: (id: string) => boolean,
) {
  // Only the relay connection transitions sends. Capture one bit, not
  // message bodies, credentials, tool failures or existing delivery history.
  store.db
    .exec(`CREATE TEMP TRIGGER IF NOT EXISTS window_delivery AFTER UPDATE OF state ON outbox
    WHEN OLD.state='sending' AND NEW.state IN ('failed','uncertain') AND NEW.schedule_id>0
      AND (NEW.agent_run_id IS NOT NULL OR NEW.window_bot_id IS NULL)
    BEGIN
      UPDATE schedules SET window_json=json_set(window_json,'$.pending',1)
      WHERE bot='window:'||NEW.bot AND chat_id=NEW.chat_id AND paused=0
        AND json_extract(window_json,'$.notices')>0
        AND json_extract(window_json,'$.approved') < CASE WHEN NEW.agent_run_id IS NULL THEN NEW.created_at ELSE
          (SELECT created_at FROM agent_runs WHERE id=NEW.agent_run_id AND bot=NEW.bot
           AND chat_id=NEW.chat_id AND schedule_id=NEW.schedule_id AND state='succeeded' AND trigger='scheduled') END;
    END;`);
  for (const row of store.all<{
    id: number;
    chat_id: string;
    identity: string;
  }>(
    "SELECT id,chat_id,json_extract(window_json,'$.botId') AS identity FROM schedules WHERE bot=?",
    windowBot(bot),
  )) {
    if (!botId || row.identity !== botId || !allowed(row.chat_id))
      store.run("DELETE FROM schedules WHERE id=?", row.id);
  }
  store.run(
    `UPDATE outbox SET state='failed',result='Window bot changed' WHERE bot=? AND state='pending' AND window_bot_id IS NOT NULL AND window_bot_id IS NOT ?`,
    bot,
    botId ?? null,
  );
}

// Called only by an idle Telegram worker, after ordinary queued work. There
// must never be a committed queued window run that can launch minutes later.
export function claimWindow(
  store: Store,
  bot: string,
  botId: string,
  now: number,
  allowed: (id: string) => boolean,
  timeoutMinutes?: import("../config.js").SmartCronTimeouts,
): AgentRun | undefined {
  const namespace = windowBot(bot);
  if (
    !store.get(
      "SELECT 1 FROM schedules WHERE bot=? AND next_run<=?",
      namespace,
      now,
    )
  )
    return;
  return transaction(store.db, () => {
    const due = store.all<Schedule & { window_json: string }>(
      "SELECT * FROM schedules WHERE bot=? AND next_run<=? ORDER BY next_run,id",
      namespace,
      now,
    );
    for (const row of due) {
      const plan: NonNullable<Schedule["window"]> = JSON.parse(row.window_json);
      if (
        plan.botId !== botId ||
        !allowed(row.chat_id) ||
        now >= plan.expires
      ) {
        store.run("DELETE FROM schedules WHERE id=?", row.id);
        continue;
      }
      const eligible =
        spendSlots(plan, now) && !row.paused && !outstanding(store, bot, row);
      let run: AgentRun | undefined;
      if (eligible && row.kind === "agent" && plan.notices === undefined) {
        queueOccurrence(store, bot, row, now, "scheduled");
        run = claimAgentRun(store, bot, now, timeoutMinutes);
        if (!run || run.schedule_id !== row.id)
          throw new Error("Window queue changed.");
        run.windowBotId = botId;
      } else if (eligible && plan.pending && plan.notices) {
        const id = store.enqueue(
          bot,
          row.chat_id,
          deliveryNotice,
          undefined,
          now,
          row.id,
        );
        store.run("UPDATE outbox SET window_bot_id=? WHERE id=?", botId, id);
        delete plan.pending;
        plan.notices--;
      }
      if (!plan.slots.length || plan.notices === 0)
        store.run("DELETE FROM schedules WHERE id=?", row.id);
      else
        store.run(
          "UPDATE schedules SET next_run=?,window_json=? WHERE id=?",
          plan.slots[0],
          JSON.stringify(plan),
          row.id,
        );
      if (run) return run;
    }
  });
}
