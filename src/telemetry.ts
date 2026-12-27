import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AcpAgent, PromptResult } from "./agents/acp.js";
import { selector } from "./agents/options.js";
import { PRESETS } from "./harnesses.js";
import { TELEMETRY_COLUMNS, turnColumns } from "./store.js";

const ROW_LIMIT = 10_000;
const GROUP_LIMIT = 32;
const HEALTH_WINDOW = 15 * 60_000;

export function telemetryHours(value?: string) {
  if (value === undefined) return 24;
  if (value === "30d") return 30 * 24;
  if (value === "90d") return 90 * 24;
  if (/^[1-9]\d{0,2}$/.test(value) && Number(value) <= 168)
    return Number(value);
  return undefined;
}

const CODEX_VERSIONS = ["2.14.1", "2.15.0", "2.16.0", "2.16.1"];
const CODEX_SOURCES = new Set(CODEX_VERSIONS.map((v) => `codex-acp@${v}`));
const FAMILIES = new Map(
  Object.entries(PRESETS).map(([id, preset]) => [preset.bin, id]),
);

function count(value: number | null | undefined) {
  return value != null && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

// Never use display names, free text, local paths or the configured fallback.
function modelLabel(value?: string | null) {
  if (
    typeof value === "string" &&
    value.length <= 64 &&
    /^(?:[a-z][\w-]*\/)?[a-z0-9][\w:-]*(?:\.\d[\w:-]*)*$/i.test(value)
  )
    return value;
}

export function turnModel(agent: AcpAgent, sessionId: string) {
  const model = selector(agent.configs(sessionId), "model");
  if (model?.values.includes(model.current)) return model.current;
}

/** Record the semantics at collection time, independent of later config changes. */
export function turnMetrics(
  result?: PromptResult,
  command?: string,
  model?: string,
) {
  const { usage, agentInfo, context, sessionCostUsd } = result ?? {};
  const source = `codex-acp@${agentInfo?.version}`;
  const verified =
    agentInfo?.name === "@agentclientprotocol/codex-acp" &&
    CODEX_SOURCES.has(source);
  return {
    harnessFamily: command
      ? (FAMILIES.get(basename(command)) ?? "custom")
      : undefined,
    modelLabel: modelLabel(model),
    sessionCostUsd:
      sessionCostUsd !== undefined &&
      Number.isFinite(sessionCostUsd) &&
      sessionCostUsd >= 0
        ? sessionCostUsd
        : undefined,
    usageSource: !usage ? "missing" : verified ? source : "unverified",
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
    totalTokens: count(usage?.totalTokens),
    cachedReadTokens: count(usage?.cachedReadTokens),
    cachedWriteTokens: count(usage?.cachedWriteTokens),
    thoughtTokens: count(usage?.thoughtTokens),
    contextUsed: count(context?.used),
    contextSize: count(context?.size),
  };
}

interface Sample {
  kind: "turn" | "handoff";
  started_at: number;
  duration_ms: number | null;
  failed: number;
  cancelled: number;
  prompt_chars: number;
  context_used: number | null;
  context_size: number | null;
  usage_source: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  thought_tokens: number | null;
  cached_read_tokens: number | null;
  cached_write_tokens: number | null;
  harness_family: string | null;
  model_label: string | null;
  session_cost_usd: number | null;
}

function latency(rows: Sample[]) {
  const values = rows
    .flatMap((row) => count(row.duration_ms) ?? [])
    .sort((a, b) => a - b);
  const n = values.length;
  return {
    samples: n,
    median: n
      ? (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2
      : null,
    p90: n ? values[Math.ceil(n * 0.9) - 1] : null,
  };
}

interface Metric {
  samples: number;
  sum: number | null;
}

function metric(): Metric {
  return { samples: 0, sum: null };
}

function add(target: Metric, value: number | null) {
  const tokens = count(value);
  if (tokens === undefined) return;
  target.samples++;
  target.sum = (target.sum ?? 0) + tokens;
  return tokens;
}

function summarize(rows: Sample[]) {
  const tokens = {
    input: metric(),
    output: metric(),
    total: metric(),
    thought: metric(),
    read: metric(),
    write: metric(),
  };
  let errors = 0,
    chars = 0,
    legacy = 0,
    missing = 0,
    unverified = 0,
    verified = 0;
  let contextSamples = 0;
  let legacyPeak: number | null = null;
  let peak: { used: number; size: number | null } | null = null;
  let matched = 0,
    matchedReads = 0,
    matchedPrompt = 0;
  let speedSamples = 0,
    speedMs = 0,
    speedTokens = 0;
  for (const row of rows) {
    errors += row.failed;
    chars += count(row.prompt_chars) ?? 0;
    const used = count(row.context_used);
    // Older rows can repeat a previous context and have no adapter identity.
    if (row.usage_source === null) {
      legacy++;
      if (used !== undefined) legacyPeak = Math.max(legacyPeak ?? 0, used);
      continue;
    }
    if (used !== undefined) {
      contextSamples++;
      if (!peak || used > peak.used)
        peak = { used, size: count(row.context_size) ?? null };
    }
    if (row.usage_source === "missing") {
      missing++;
      continue;
    }
    if (!CODEX_SOURCES.has(row.usage_source)) {
      unverified++;
      continue;
    }
    verified++;
    const input = add(tokens.input, row.input_tokens);
    const output = add(tokens.output, row.output_tokens);
    const total = add(tokens.total, row.total_tokens);
    add(tokens.thought, row.thought_tokens);
    const read = add(tokens.read, row.cached_read_tokens);
    const write = add(tokens.write, row.cached_write_tokens);
    const duration = count(row.duration_ms);
    if (!row.failed && !row.cancelled && output && duration) {
      speedSamples++;
      speedMs += duration;
      speedTokens += output;
    }
    // These Codex ACP versions subtract both cache components from input.
    // Require a complete, consistent partition on the very same prompt.
    if (
      input === undefined ||
      read === undefined ||
      write === undefined ||
      output === undefined
    )
      continue;
    const prompt = input + read + write;
    if (prompt <= 0 || prompt + output !== total) continue;
    matched++;
    matchedReads += read;
    matchedPrompt += prompt;
  }
  return {
    rows: rows.length,
    errors,
    promptChars: chars,
    latencyMs: latency(rows),
    context: { samples: contextSamples, peak, legacyPeak },
    usage: { verified, missing, unverified, legacy },
    tokens,
    cache: {
      matched,
      reads: matched ? matchedReads : null,
      prompt: matched ? matchedPrompt : null,
      hitPercent: matchedPrompt ? (100 * matchedReads) / matchedPrompt : null,
    },
    speed: {
      samples: speedSamples,
      outputTokensPerSecond: speedMs ? (1000 * speedTokens) / speedMs : null,
    },
  };
}

type Health = "unknown" | "success" | "error" | "incident" | "recovered";

function health(rows: Sample[], now: number) {
  let state: Health = "unknown";
  let last = 0,
    incidents = 0,
    recoveries = 0;
  // Query order is newest first. Equal starts use insertion order.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.cancelled) continue;
    if (!row.failed) {
      if (state === "incident") {
        recoveries++;
        state = "recovered";
      } else state = "success";
    } else if (
      (state === "error" || state === "incident") &&
      row.started_at - last <= HEALTH_WINDOW
    ) {
      if (state !== "incident") incidents++;
      state = "incident";
    } else state = "error";
    last = row.started_at;
  }
  if (now - last > HEALTH_WINDOW) state = "unknown";
  return { state, incidents, recoveries };
}

/** No raw turns, timing arrays, session IDs or error text leave the reader. */
export function telemetrySnapshot(
  db: DatabaseSync,
  bot: string,
  chatId: string | null,
  hours: number,
  now: number,
) {
  if (
    !Number.isSafeInteger(hours) ||
    hours < 1 ||
    (hours > 168 && hours !== 720 && hours !== 2160)
  )
    throw new RangeError("Invalid telemetry window");
  // The read-only CLI may open a database before its first upgraded relay start.
  const columns = turnColumns(db);
  const optional = Object.keys(TELEMETRY_COLUMNS).map((name) =>
    columns.has(name) ? name : `NULL AS ${name}`,
  );
  const query =
    db.prepare(`SELECT kind, started_at, duration_ms, error IS NOT NULL AS failed,
    stop_reason IS 'cancelled' AS cancelled, prompt_chars,
    context_used, context_size, input_tokens, output_tokens, total_tokens, ${optional.join(", ")}
    FROM turns WHERE bot=? AND started_at BETWEEN ? AND ?
    AND kind IN ('turn','handoff') ${chatId === null ? "" : "AND chat_id=?"}
    ORDER BY started_at DESC, id DESC LIMIT ?`);
  const rows = query.all(
    bot,
    now - hours * 3_600_000,
    now,
    ...(chatId === null ? [] : [chatId]),
    ROW_LIMIT + 1,
  ) as unknown as Sample[];
  const partial = rows.length > ROW_LIMIT;
  if (partial) rows.pop();
  const groups = new Map<
    string,
    { harness: string; model: string; rows: Sample[] }
  >();
  const sources = new Map<
    string,
    { harness: string; kind: Sample["kind"]; rows: Sample[] }
  >();
  let costSamples = 0,
    costPeak: number | null = null;
  for (const row of rows) {
    // Restrict even pre-existing DB labels before including them in a reply.
    const family = row.harness_family;
    const harness =
      family && (family === "custom" || Object.hasOwn(PRESETS, family))
        ? family
        : "unknown";
    const model = modelLabel(row.model_label) ?? "unknown";
    const source = `${harness}:${row.kind}`;
    if (!sources.has(source))
      sources.set(source, { harness, kind: row.kind, rows: [] });
    sources.get(source)!.rows.push(row);
    let key = `${harness}:${model}`;
    if (!groups.has(key) && groups.size >= GROUP_LIMIT) key = "other";
    if (!groups.has(key))
      groups.set(
        key,
        key === "other"
          ? { harness: "(other)", model: "(other)", rows: [] }
          : { harness, model, rows: [] },
      );
    groups.get(key)!.rows.push(row);
    const cost = row.session_cost_usd;
    if (cost !== null && Number.isFinite(cost) && cost >= 0) {
      costSamples++;
      costPeak = Math.max(costPeak ?? 0, cost);
    }
  }
  return {
    scope: chatId === null ? ("bot" as const) : ("chat" as const),
    hours,
    limit: ROW_LIMIT,
    partial,
    turns: summarize(rows.filter((r) => r.kind === "turn")),
    handoffs: summarize(rows.filter((r) => r.kind === "handoff")),
    combined: summarize(rows),
    sessionCostUsd: { samples: costSamples, peak: costPeak },
    byHarnessModel: [...groups.values()]
      .map(({ harness, model, rows }) => ({
        harness,
        model,
        ...summarize(rows),
      }))
      .sort((a, b) => b.rows - a.rows),
    health: [...sources.values()].map(({ harness, kind, rows }) => ({
      harness,
      kind,
      ...health(rows, now),
    })),
  };
}

export type TelemetrySnapshot = ReturnType<typeof telemetrySnapshot>;

function show(metric: Metric, rows: number) {
  return metric.sum === null
    ? "unavailable"
    : `${metric.sum} (${metric.samples}/${rows})`;
}

function format(label: string, summary: TelemetrySnapshot["combined"]) {
  const { rows: n, usage, context, tokens, cache, latencyMs, speed } = summary;
  if (!n) return `${label}: 0`;
  const peak = context.peak
    ? `${context.peak.used} of ${context.peak.size ?? "?"} tokens`
    : "unavailable";
  const hit =
    cache.hitPercent === null
      ? "unavailable"
      : `${cache.hitPercent.toFixed(2)}% (${cache.reads}/${cache.prompt} prompt tokens)`;
  return [
    `${label}: ${n} (${summary.errors} errors) · prompt chars: ${summary.promptChars}`,
    `Context peak: ${peak} (${context.samples}/${n})`,
    ...(context.legacyPeak === null
      ? []
      : [`Legacy context peak: ${context.legacyPeak} tokens (may be stale)`]),
    `Usage: ${usage.verified}/${n} verified, ${usage.missing} missing, ${usage.unverified} unverified, ${usage.legacy} legacy`,
    `Tokens: input ${show(tokens.input, n)}, output ${show(tokens.output, n)}, total ${show(tokens.total, n)}`,
    `Thought: ${show(tokens.thought, n)} · cache read: ${show(tokens.read, n)}, write: ${show(tokens.write, n)}`,
    `Cache hit: ${hit} · matched ${cache.matched}/${n}`,
    `Latency median/p90 (ms): ${latencyMs.median ?? "–"}/${latencyMs.p90 ?? "–"} (${latencyMs.samples}/${n})`,
    `End-to-end output tokens/s: ${speed.outputTokensPerSecond?.toFixed(2) ?? "unavailable"} (${speed.samples}/${n})`,
  ].join("\n");
}

export function telemetryReport(
  db: DatabaseSync,
  bot: string,
  chatId: string | null,
  hours: number,
  now: number,
) {
  const {
    turns,
    handoffs,
    combined,
    sessionCostUsd,
    byHarnessModel,
    health,
    partial,
    limit,
  } = telemetrySnapshot(db, bot, chatId, hours, now);
  const scope = chatId === null ? `${bot}, all chats` : "this chat";
  const window = hours > 168 ? `${hours / 24}d` : `${hours}h`;
  const lines = [
    `Telemetry · ${scope} · last ${window}`,
    ...(partial ? [`Partial: newest ${limit} attempts only.`] : []),
    ...(combined.rows
      ? [
          `Token sums use verified Codex ACP only (${CODEX_VERSIONS.join(", ")}). Input excludes cache.`,
        ]
      : []),
    format("Turns", turns),
    format("Handoffs", handoffs),
    ...(turns.rows && handoffs.rows ? [format("Combined", combined)] : []),
  ];
  if (combined.rows)
    lines.push(
      `Peak cumulative session cost (USD): ${sessionCostUsd.peak ?? "unavailable"} (${sessionCostUsd.samples}/${combined.rows})`,
    );
  lines.push(
    health.length
      ? [
          "Attempt health (15 min) · incidents/recoveries",
          ...health.map(
            (h) =>
              `${h.harness} ${h.kind}: ${h.state} · ${h.incidents}/${h.recoveries}`,
          ),
        ].join("\n")
      : "Attempt health: unknown",
  );
  if (byHarnessModel.length)
    lines.push(
      [
        "Harness / model · attempts, errors, median/p90 ms, total tokens",
        ...byHarnessModel.map(
          (s) =>
            `${s.harness} / ${s.model} · ${s.rows}, ${s.errors}, ${s.latencyMs.median ?? "–"}/${s.latencyMs.p90 ?? "–"}, ${show(s.tokens.total, s.rows)}`,
        ),
      ].join("\n"),
    );
  const text = lines.join("\n\n");
  if (chatId !== null && text.length > 3800)
    return (
      text.slice(0, text.lastIndexOf("\n", 3800)) +
      "\n… additional groups omitted"
    );
  return text;
}
