// Adapted from pi-bot src/telegram-crons.ts (4a5ddab), including the paged
// list, target snapshots, confirmation screens and owned reply receipts.
// Copyright (c) 2026 ForgeZ, MIT. See ../../LICENSE.
import { randomBytes } from "node:crypto";
import {
  describeCronCorrection,
  listCronCorrections,
  removeCronCorrection,
} from "../memory/cron-corrections.js";
import { transaction, type Store } from "../store.js";
import { planWindow, type WindowPlan } from "../schedule/daily-window.js";
import {
  approveWindow,
  deliveryNotice,
  pauseWindow,
  createSchedule,
  digest,
  listSchedules,
  MAX_TEXT,
  runScheduleNow,
  scheduleAction,
  ScheduleError,
  scheduleHistory,
  recentAgentHistory,
  validateAgent,
  updateSchedule,
  validateText,
  type Schedule,
  type Scope,
  type Timing,
} from "../schedule/schedules.js";
import type { Choices } from "../agents/options.js";
import type { Channel, InboundMessage, InlineKeyboard } from "./channel.js";
import {
  startTime,
  timePicker,
  timingLabel,
  type TimeStep,
} from "./telegram-cron-time.js";

type Target = { id: number; hash: string };
type Action =
  | { action: "list"; page: number }
  | { action: "detail"; target?: Target }
  | { action: "window"; watch: boolean }
  | { action: "approveWindow"; plan: WindowPlan; text: string }
  | { action: "pick"; step: TimeStep; agent?: boolean }
  | { action: "time"; timing: Timing }
  | { action: "create"; timing: Timing; text: string }
  | { action: "setting" | "reset"; field: keyof Choices }
  | { action: "removeCorrection"; hash: string }
  | {
      action: "save";
      change: { text: string } | { timing: Timing } | { agent: Choices };
    }
  | {
      action:
        | "convert"
        | "toggle"
        | "editText"
        | "history"
        | "confirmRemoveCorrection"
        | "recent"
        | "preview"
        | "confirmPreview"
        | "run"
        | "enqueue"
        | "delete"
        | "remove"
        | "close";
    };

interface Menu {
  botId: string;
  timezone: string;
  expiresAt: number;
  messageId?: string;
  page: number;
  target?: Target;
  creatingAgent?: boolean;
  prompt?: Timing | "edit" | "window" | "watch" | keyof Choices;
  actions: Record<string, Action>;
}

const promptHeader = "Fio · /crons\n";
const expired = "Menu expired or changed. Use /crons again.";
const capture = (row: Schedule): Target => ({
  id: row.id,
  hash: digest(JSON.stringify(row)),
});
const promptKey = (scope: Scope, id: string) =>
  `telegram:cron-prompt:${scope.bot}:${scope.chat_id}:${id}`;
const statuses: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  silent: "Silent",
  duplicate: "Duplicate · not sent",
  succeeded: "Succeeded",
  unverified: "Completed · unverified",
  pending: "Queued",
  sending: "Sending",
  sent: "Delivered",
  failed: "Failed",
  uncertain: "Delivery uncertain",
};

const access =
  "The agent can use the bot’s workspace, memory and authorized tools.";
function usageLabel(raw: string) {
  try {
    const { totalTokens, inputTokens, outputTokens } = JSON.parse(raw);
    if (Number.isFinite(totalTokens)) return totalTokens + " tokens";
    return [
      Number.isFinite(inputTokens) && inputTokens + " input tokens",
      Number.isFinite(outputTokens) && outputTokens + " output tokens",
    ]
      .filter(Boolean)
      .join(", ");
  } catch {
    return "";
  }
}

function historyLine(
  item: ReturnType<typeof scheduleHistory>[number],
  format: Intl.DateTimeFormat,
) {
  const date = format.format(item.created_at);
  if (!item.trigger) return date + " · " + (statuses[item.state] ?? "Unknown");
  const state =
    item.state === "uncertain"
      ? "Run uncertain"
      : (statuses[item.state] ?? "Unknown");
  const line = [
    date,
    "#" + item.schedule_id,
    "run #" + item.run_id,
    item.trigger === "manual" ? "Manual" : "Scheduled",
    state,
    item.delivery && "Telegram: " + (statuses[item.delivery] ?? "Unknown"),
    item.duration_ms != null && item.duration_ms + " ms",
    item.usage && usageLabel(item.usage),
  ]
    .filter(Boolean)
    .join(" · ");
  // Reserve room for all eight entries, even for long results.
  if (item.state === "silent") return line;
  const value =
    item.state === "unverified"
      ? item.result || item.error
      : item.error || item.result;
  if (!value) return line;
  const preview = value.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "");
  return line + "\n" + preview + (preview.length < value.length ? "…" : "");
}

const MAX_LIST_TITLE = 32;
const NAME_PREFIX = /^(.{1,24}?)(?:\s+[-–—|·]\s+|\s*:\s+)(.+)$/;
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

function firstSentence(text: string) {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.replace(/\s+/g, " ").trim())
      .find(Boolean) ?? "";
  const end = line.search(/[.!?…]+(?:\s+|$)/);
  const sentence = (end >= 0 ? line.slice(0, end) : line).trim();
  return sentence || line;
}

function splitNamePrefix(title: string) {
  const match = NAME_PREFIX.exec(title);
  if (!match) return undefined;
  const prefix = match[1]!.trim();
  const rest = match[2]!.trim();
  if (!prefix || !rest) return undefined;
  return { key: prefix.toLocaleLowerCase(), rest };
}

function truncateTitle(text: string, limit: number) {
  const units = Array.from(graphemes.segment(text), (part) => part.segment);
  if (units.length <= limit) return text;
  return (
    units
      .slice(0, limit - 1)
      .join("")
      .trimEnd() + "…"
  );
}

function scheduleLabels(schedules: Schedule[], timeZone: string) {
  if (!schedules.length) return [];
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const shortDate = (timestamp: number) => {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(timestamp)
        .map(({ type, value }) => [type, value]),
    );
    return `${parts.month} ${parts.day} ${parts.hour}:${parts.minute}`;
  };
  const parsed = schedules.map((item) => {
    const sentence = firstSentence(item.text);
    const split = splitNamePrefix(sentence);
    return { item, sentence, split };
  });
  const prefixCounts = new Map<string, number>();
  const titlePrefixes = new Map<string, Set<string>>();
  for (const { sentence, split } of parsed) {
    if (split)
      prefixCounts.set(split.key, (prefixCounts.get(split.key) ?? 0) + 1);
    const titleKey = (split ? split.rest : sentence).toLocaleLowerCase();
    let owners = titlePrefixes.get(titleKey);
    if (!owners) {
      owners = new Set();
      titlePrefixes.set(titleKey, owners);
    }
    owners.add(split?.key ?? "");
  }
  const colliding = new Set<string>();
  for (const owners of titlePrefixes.values())
    if (owners.size > 1) for (const owner of owners) colliding.add(owner);
  const repeated = [...prefixCounts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([key]) => key);
  const stripPrefix =
    repeated.length === 1 && !colliding.has(repeated[0]!)
      ? repeated[0]
      : undefined;
  const baseLabels = parsed.map(({ item, sentence, split }) => {
    const rawTitle = split && stripPrefix === split.key ? split.rest : sentence;
    const title = truncateTitle(rawTitle, MAX_LIST_TITLE);
    const when = `${item.paused ? "⏸ " : ""}${shortDate(item.next_run)}`;
    return `${when} · ${title}`;
  });
  const totals = new Map<string, number>();
  for (const label of baseLabels)
    totals.set(label, (totals.get(label) ?? 0) + 1);
  const used = new Set(
    baseLabels.filter((label) => (totals.get(label) ?? 0) < 2),
  );
  const seen = new Map<string, number>();
  return baseLabels.map((label) => {
    if ((totals.get(label) ?? 0) < 2) return label;
    let n = (seen.get(label) ?? 0) + 1;
    while (used.has(`${label} (${n})`)) n++;
    seen.set(label, n);
    const next = `${label} (${n})`;
    used.add(next);
    return next;
  });
}

function windowReview(plan: WindowPlan, zone: string, text: string) {
  return [
    `Daily ${plan.clock} inclusive · ${zone} · ${plan.slots.length} total slots left`,
    `First: ${new Date(plan.slots[0]).toISOString()} · Expires: ${new Date(plan.expires).toISOString()}`,
    "Missed slots count. No replay or renewal.",
    plan.notices !== undefined
      ? `Only new failed or uncertain scheduled deliveries in this chat. Up to ${plan.notices} fixed notices left. No agent. Notice:`
      : "Each slot can start a paid, fresh agent session with the bot defaults, workspace and native tools. No Fio MCP or ACP permission grants. Prompt:",
    text,
  ].join("\n");
}

function render(
  store: Store,
  scope: Scope,
  menu: Menu,
  action: Action,
  now: number,
  rows: InlineKeyboard,
  reply?: string,
) {
  const add = (text: string, next: Action) => {
    const callback_data = "cron:" + randomBytes(16).toString("hex");
    menu.actions[callback_data] = next;
    return { text, callback_data };
  };
  const schedules = listSchedules(store, scope);
  const target =
    action.action === "detail" ? (action.target ?? menu.target) : menu.target;
  let row = target && schedules.find((item) => item.id === target.id);
  if (target && (!row || capture(row).hash !== target.hash))
    throw new ScheduleError(expired);
  const zone = scope.timezone;
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const list: Action = { action: "list", page: menu.page };
  const detail: Action = { action: "detail" };
  const pick: Action = { action: "pick", step: startTime };
  const back = (next: Action) => add("← Back", next);
  const prompt = menu.prompt;
  delete menu.prompt;
  delete menu.messageId;
  menu.actions = {};
  const agent = row?.kind === "agent";
  const name = agent ? "Agent task" : "Reminder";
  const kind = name.toLowerCase();
  const settingChange = (field: keyof Choices, value?: string): Action => {
    if (!row || !agent) throw new ScheduleError(expired);
    const choices: Choices = {
      model: row.model ?? undefined,
      effort: row.effort ?? undefined,
      [field]: value,
    };
    validateAgent(choices);
    return { action: "save", change: { agent: choices } };
  };
  let notice = "";
  if (reply !== undefined) {
    if (prompt === "watch" || prompt === "window") {
      const watch = prompt === "watch";
      const match = /^(\S+)\s+([1-9]\d{0,2})(?:\s*\|\s*(.+))?$/s.exec(
        reply.trim(),
      );
      const plan =
        match && planWindow(match[1], Number(match[2]), zone, now, watch);
      if (!match || !plan || watch === !!match[3])
        throw new ScheduleError(
          "Invalid grid, total or prompt. Check the example and limits, then reply again.",
        );
      const text = watch ? deliveryNotice : match[3];
      validateText(text);
      rows.push([
        add(watch ? "Enable delivery watch" : "Approve agent window", {
          action: "approveWindow",
          plan,
          text,
        }),
        back(list),
      ]);
      return `Approve in this private chat?\n${windowReview(plan, zone, text)}`;
    }
    validateText(reply);
    if (prompt === "model" || prompt === "effort") {
      rows.push([
        add("Confirm change", settingChange(prompt, reply)),
        back(detail),
      ]);
      return `Set the ${prompt} for agent task #${row!.id} to ${reply}?`;
    }
    if (prompt === "edit" && row) {
      rows.push([
        add("Confirm change", { action: "save", change: { text: reply } }),
        back(detail),
      ]);
      return `Change the ${agent ? "prompt" : "text"} of ${kind} #${row.id}?\n\n${reply}`;
    }
    if (!prompt || prompt === "edit" || row) throw new ScheduleError(expired);
    rows.push([
      add("Confirm create", { action: "create", timing: prompt, text: reply }),
      back(pick),
    ]);
    return `Create this ${menu.creatingAgent ? "agent task using the bot defaults" : "reminder"} in this chat?${menu.creatingAgent ? "\n" + access : ""}\n${timingLabel(prompt)} · ${zone}\n\n${reply}`;
  }
  switch (action.action) {
    case "close":
      return "Menu closed. Use /crons to open it again.";
    case "recent": {
      const runs = recentAgentHistory(store, scope);
      rows.push([back(list)]);
      return (
        `Recent agent runs · ${zone}\n\n` +
        (runs.map((item) => historyLine(item, format)).join("\n\n") ||
          "No runs yet.")
      );
    }
    case "list":
      delete menu.creatingAgent;
      menu.page = action.page;
      row = undefined;
      break;
    case "window":
      menu.prompt = action.watch ? "watch" : "window";
      rows.push([back(list)]);
      return `${promptHeader}Reply directly with a daily grid and total slots${action.watch ? "" : " | prompt"}. Example:\n07:00-22:00/30m 31${action.watch ? "" : " | Summarize briefing.txt"}\n${zone} · Same day, aligned endpoints, 30/60/120 minutes. ${action.watch ? "One full grid at most; must finish within 24 hours." : "Up to 30 full grids or 930 slots, whichever is less."}`;
    case "approveWindow":
      row = approveWindow(
        store,
        scope,
        menu.botId,
        action.plan,
        action.text,
        now,
      );
      notice = "Window approved.";
      break;
    case "pick": {
      if (action.agent) menu.creatingAgent = true;
      const picker = timePicker(action.step, zone);
      for (const buttons of picker.rows)
        rows.push(
          buttons.map(({ text, next }) => {
            if (next === "back") return add(text, row ? detail : list);
            return add(
              text,
              "kind" in next
                ? { action: "pick", step: next }
                : { action: "time", timing: next },
            );
          }),
        );
      return picker.text;
    }
    case "time":
      if (row) {
        rows.push([
          add("Confirm change", {
            action: "save",
            change: { timing: action.timing },
          }),
          back(pick),
        ]);
        return `Change the time of ${kind} #${row.id}?\n${timingLabel(action.timing)} · ${zone}\n\n${row.text}`;
      }
      menu.prompt = action.timing;
      rows.push([back(pick)]);
      return `${promptHeader}${timingLabel(action.timing)} · ${zone}\nReply directly to this message with the ${menu.creatingAgent ? "agent prompt" : "reminder text"} (up to ${MAX_TEXT} characters). You’ll review it before saving.`;
    case "create":
      row = createSchedule(
        store,
        scope,
        action.text,
        action.timing,
        now,
        menu.creatingAgent ? {} : undefined,
      );
      notice = menu.creatingAgent ? "Agent task created." : "Reminder created.";
      delete menu.creatingAgent;
      break;
    case "detail":
      break;
    default: {
      if (!row) throw new ScheduleError(expired);
      const { id } = row;
      switch (action.action) {
        case "convert":
          rows.push([
            add("Confirm conversion", {
              action: "save",
              change: { agent: {} },
            }),
            back(detail),
          ]);
          return `Convert reminder #${id} to an agent task? The text below will run as an agent prompt with the bot defaults. Timing stays the same. ${access}\n\n${row.text}`;
        case "reset":
          rows.push([
            add("Confirm change", settingChange(action.field)),
            back(detail),
          ]);
          return `Use the bot default for ${action.field} on agent task #${id}?`;
        case "setting": {
          const { field } = action;
          menu.prompt = field;
          if (row[field] !== null)
            rows.push([add("Use bot default", { action: "reset", field })]);
          rows.push([back(detail)]);
          return `${promptHeader}Reply directly with the ${field} ID for agent task #${id}. Current value: ${row[field] ?? "bot default"}. The agent checks support at run time.`;
        }
        case "editText":
          menu.prompt = "edit";
          rows.push([back(detail)]);
          return `${promptHeader}Reply directly to this message with the new ${agent ? "prompt" : "text"} for ${kind} #${id} (up to ${MAX_TEXT} characters). You’ll review it before saving.\n\n${row.text}`;
        case "save":
          row = updateSchedule(store, scope, id, action.change, now);
          notice =
            row.kind === "agent" ? "Agent task updated." : "Reminder updated.";
          break;
        case "toggle":
          row = row.window
            ? pauseWindow(store, scope, id, !row.paused, now)
            : updateSchedule(store, scope, id, { paused: !row.paused }, now);
          break;
        case "history": {
          const history = scheduleHistory(store, scope, id);
          rows.push([back(detail)]);
          return (
            `${agent ? "Run" : "Delivery"} history · #${id}\nQueued at · ${zone}\n\n` +
            (history.map((item) => historyLine(item, format)).join("\n\n") ||
              (agent ? "No runs yet." : "No deliveries yet."))
          );
        }
        case "confirmRemoveCorrection": {
          const [correction] = listCronCorrections(
            store.db,
            scope.bot,
            scope.chat_id,
            id,
          );
          if (!correction) throw new ScheduleError(expired);
          rows.push([
            add("Confirm removal", {
              action: "removeCorrection",
              hash: digest(JSON.stringify(correction)),
            }),
            back(detail),
          ]);
          return `Remove the correction for Smart Cron #${id}?\n\n${describeCronCorrection(correction)}`;
        }
        case "removeCorrection": {
          const [correction] = listCronCorrections(
            store.db,
            scope.bot,
            scope.chat_id,
            id,
          );
          if (!correction || digest(JSON.stringify(correction)) !== action.hash)
            throw new ScheduleError(expired);
          removeCronCorrection(store.db, correction);
          notice = "Correction removed.";
          break;
        }
        case "preview":
          if (!agent) {
            rows.push([back(detail)]);
            return `Preview · reminder #${id}\n\n${row.text}`;
          }
          rows.push([
            add("Confirm preview", { action: "confirmPreview" }),
            back(detail),
          ]);
          return `Preview agent task #${id}? This runs real tools and may have external side effects. It is not a dry run. The result appears only here. History and timing stay unchanged.\nModel: ${row.model ?? "bot default"} · Effort: ${row.effort ?? "bot default"}\n\n${row.text}`;
        case "confirmPreview":
          if (!agent) throw new ScheduleError(expired);
          rows.push([back(detail)]);
          return row;
        case "run":
          rows.push([
            add("Confirm run now", { action: "enqueue" }),
            back(detail),
          ]);
          return `Queue ${kind} #${id} now? Its schedule will stay the same.${agent ? "\n" + access : ""}\n\n${row.text}`;
        case "enqueue":
          runScheduleNow(store, scope, id, now);
          notice = agent
            ? "Agent task queued. Check History for results."
            : "Reminder queued. Check History for delivery.";
          break;
        case "delete":
          rows.push([
            add("Confirm delete", { action: "remove" }),
            back(detail),
          ]);
          return `Delete ${kind} #${id}? ${agent ? "Queued tasks may still run." : "Already queued messages may still arrive."}\n\n${row.text}`;
        case "remove":
          scheduleAction(store.db, scope, "schedule_cancel", { id }, now);
          schedules.splice(schedules.indexOf(row), 1);
          row = undefined;
          notice = name + " deleted.";
          break;
      }
    }
  }

  if (row) {
    if (row.window) {
      if (row.window.botId !== menu.botId) throw new ScheduleError(expired);
      menu.target = capture(row);
      rows.push(
        [
          add(row.paused ? "Reapprove remaining slots" : "Pause", {
            action: "toggle",
          }),
        ],
        [
          add("History", { action: "history" }),
          add("Delete…", { action: "delete" }),
        ],
        [back(list)],
      );
      return [
        notice,
        `${row.window.notices ? "Delivery watch" : "Agent window"} #${row.id} · ${row.paused ? "Paused" : "Active"} · this private chat`,
        windowReview(row.window, row.timezone!, row.text),
      ]
        .filter(Boolean)
        .join("\n");
    }
    const isAgent = row.kind === "agent";
    const [correction] = isAgent
      ? listCronCorrections(store.db, scope.bot, scope.chat_id, row.id)
      : [];
    menu.target = capture(row);
    rows.push(
      [
        add(row.paused ? "Resume" : "Pause", { action: "toggle" }),
        add("Preview", { action: "preview" }),
        add("Run now", { action: "run" }),
      ],
      [
        add("Edit time", pick),
        add(isAgent ? "Edit prompt" : "Edit text", { action: "editText" }),
      ],
      [
        add("History", { action: "history" }),
        add("Delete…", { action: "delete" }),
      ],
      ...(isAgent
        ? [
            [
              add("Edit model", { action: "setting", field: "model" }),
              add("Edit effort", { action: "setting", field: "effort" }),
            ],
          ]
        : [[add("Convert to agent task", { action: "convert" })]]),
      ...(correction
        ? [[add("Remove correction…", { action: "confirmRemoveCorrection" })]]
        : []),
      [back(list)],
    );
    const repeat = row.cron
      ? `${timingLabel({ cron: row.cron })} · ${row.timezone}`
      : "One time";
    const when = `${row.paused ? "Scheduled" : "Next"}: ${format.format(row.next_run)} · ${zone}`;
    return [
      notice,
      `${isAgent ? "Agent task" : "Reminder"} #${row.id} · ${row.paused ? "Paused" : "Active"}`,
      repeat,
      when,
      isAgent &&
        `Model: ${row.model ?? "bot default"} · Effort: ${row.effort ?? "bot default"}`,
      isAgent &&
        (correction
          ? describeCronCorrection(correction)
          : "No current correction."),
      "\n" + row.text,
    ]
      .filter(Boolean)
      .join("\n");
  }
  delete menu.target;
  const pages = Math.max(1, Math.ceil(schedules.length / 8));
  const page = Math.min(Math.max(0, menu.page), pages - 1);
  menu.page = page;
  const paging = pages > 1 ? ` · ${page + 1}/${pages}` : "";
  const lines = [`Crons (${schedules.length})${paging} · ${zone}`];
  if (!schedules.length)
    lines.push("No reminders or agent tasks in this chat.");
  const listLabels = scheduleLabels(schedules, zone);
  const start = page * 8;
  for (const [offset, item] of schedules.slice(start, start + 8).entries()) {
    rows.push([
      add(listLabels[start + offset]!, {
        action: "detail",
        target: capture(item),
      }),
    ]);
  }
  const nav = [];
  if (page) nav.push(add("← Previous", { action: "list", page: page - 1 }));
  if (page + 1 < pages)
    nav.push(add("Next →", { action: "list", page: page + 1 }));
  if (nav.length) rows.push(nav);
  rows.push(
    [
      add("Create reminder", pick),
      add("Create agent task", { ...pick, agent: true }),
    ],
    [
      add("Daily agent window", { action: "window", watch: false }),
      add("Watch deliveries", { action: "window", watch: true }),
    ],
    [
      add("Recent runs", { action: "recent" }),
      add("Close", { action: "close" }),
    ],
  );
  return [notice, ...lines].filter(Boolean).join("\n");
}

/** A returned panel must no longer accept callbacks from its old cron screen. */
export function forgetCronPanel(store: Store, scope: Scope, id: string) {
  const key = `telegram:cron-menu:${scope.bot}:${scope.chat_id}`;
  store.run(
    `DELETE FROM kv WHERE key=? AND CASE WHEN json_valid(value) THEN json_extract(value,'$.messageId') END=?`,
    key,
    id,
  );
}

/** One current keyboard per private owner. A new keyboard is inert until
 * Telegram returns its message ID. Never hold the write lock across I/O. */
export async function cronMenu(
  store: Store,
  scope: Scope,
  channel: Channel,
  message: InboundMessage,
  now: number,
  open: boolean,
  authorized: () => boolean,
  flush: () => void,
  preview?: (row: Schedule) => boolean,
  panel?: (id: string, rows: InlineKeyboard) => InlineKeyboard,
): Promise<string | undefined> {
  const botId = channel.telegramBotId;
  if (!botId || !channel.showMenu || !authorized()) return expired;
  const key = `telegram:cron-menu:${scope.bot}:${scope.chat_id}`;
  const token = message.callbackData;
  const reply = message.telegramReply;
  const rows: InlineKeyboard = [];
  const prepare = () => {
    let menu: Menu;
    let action: Action = { action: "list", page: 0 };
    let editId: string | undefined;
    let input: string | undefined;
    if (open) {
      if (token?.startsWith("menu:")) editId = message.messageId;
      menu = {
        botId,
        timezone: scope.timezone,
        expiresAt: now + 15 * 60_000,
        page: 0,
        actions: {},
      };
    } else {
      const saved = store.getKv(key);
      if (!saved) throw new ScheduleError(expired);
      menu = JSON.parse(saved);
      if (
        menu.botId !== botId ||
        menu.timezone !== scope.timezone ||
        menu.expiresAt <= now ||
        !menu.messageId
      )
        throw new ScheduleError(expired);
      if (token) {
        if (
          message.telegramCallbackBotId !== botId ||
          message.messageId !== menu.messageId ||
          !Object.hasOwn(menu.actions, token)
        )
          throw new ScheduleError(expired);
        action = menu.actions[token];
        editId = menu.messageId;
      } else {
        if (
          !menu.prompt ||
          reply?.messageId !== menu.messageId ||
          reply.botId !== botId ||
          !reply.text
        )
          throw new ScheduleError(expired);
        if (
          (menu.prompt === "window" || menu.prompt === "watch") &&
          (message.forwarded || message.unsupported || message.hasBlockquote)
        )
          throw new ScheduleError(expired);
        input = message.text;
      }
    }
    let text: string | Schedule;
    try {
      text = render(store, scope, menu, action, now, rows, input);
    } catch (error) {
      // A refused action must stay refused on replay even if a pending
      // delivery finishes or space becomes available later. The owner
      // can correct invalid text by replying to the same prompt again.
      if (!token || !(error instanceof ScheduleError)) throw error;
      store.run("DELETE FROM kv WHERE key=?", key);
      return {
        error:
          error.message === expired
            ? expired
            : error.message + " Use /crons again.",
      };
    }
    const pending = JSON.stringify(menu);
    store.setKv(key, pending);
    // Always give a text prompt a fresh ID. A reply to an earlier prompt
    // must not fill a later field, even when both were in the same menu.
    return {
      menu,
      pending,
      text,
      editId: menu.prompt ? undefined : editId,
      queued: action.action === "enqueue",
    };
  };
  try {
    const result = transaction(store.db, prepare);
    if ("error" in result) return result.error;
    const { menu, pending, editId, queued } = result;
    const text =
      typeof result.text === "string"
        ? result.text
        : preview?.(result.text)
          ? "Running preview. Results will appear in this chat."
          : "Agent busy. Try Preview again later.";
    if (queued) flush();
    let id: string;
    try {
      id = await channel.showMenu(
        scope.chat_id,
        text,
        editId && panel ? panel(editId, rows) : rows,
        editId,
      );
    } catch {
      if (!editId || !authorized() || store.getKv(key) !== pending)
        throw new Error();
      id = await channel.showMenu(scope.chat_id, text, rows);
    }
    if (!/^[1-9]\d*$/.test(id)) throw new Error();
    transaction(store.db, () => {
      // Keep just an ID receipt for obsolete prompts so even slash-prefixed
      // replies to them cannot escape into commands, approvals or ACP.
      if (menu.prompt) store.setKv(promptKey(scope, id), "1");
      store.run(
        "UPDATE kv SET value=? WHERE key=? AND value=?",
        JSON.stringify({ ...menu, messageId: id }),
        key,
        pending,
      );
    });
  } catch (error) {
    return error instanceof ScheduleError
      ? error.message
      : "Could not show the reminder menu. Check /crons before trying again.";
  }
}

export function isCronReply(
  store: Store,
  scope: Scope,
  message: InboundMessage,
) {
  // A visible prompt may have lost its send receipt. Its header only
  // blocks dispatch to other handlers. Acceptance always needs the ID.
  const reply = message.telegramReply;
  return (
    reply &&
    (reply.quotedText?.startsWith(promptHeader) ||
      store.getKv(promptKey(scope, reply.messageId)) !== undefined)
  );
}

// A changed Telegram identity or a revoked allowlist entry must not revive
// an old keyboard when the previous configuration is restored.
export function pruneCronMenus(
  store: Store,
  bot: string,
  botId: string | undefined,
  allowed: (id: string) => boolean,
  now: number,
) {
  const prefix = `telegram:cron-menu:${bot}:`;
  const menus = store.all<{ key: string; value: string }>(
    "SELECT key,value FROM kv WHERE key GLOB ?",
    prefix + "*",
  );
  for (const { key, value } of menus) {
    const menu: Menu = JSON.parse(value);
    if (
      menu.expiresAt <= now ||
      menu.botId !== botId ||
      !allowed(key.slice(prefix.length))
    )
      store.run("DELETE FROM kv WHERE key=? AND value=?", key, value);
  }
}
