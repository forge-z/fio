import type { DatabaseSync } from "node:sqlite";
import type { PromptResult } from "./agents/acp.js";
import { TELEMETRY_COLUMNS, turnColumns } from "./store.js";

export function telemetryHours(value?: string) {
  if (value === undefined) return 24;
  if (/^[1-9]\d{0,2}$/.test(value) && Number(value) <= 168)
    return Number(value);
  return undefined;
}

const CODEX_VERSIONS = ["2.14.1", "2.15.0", "2.16.0", "2.16.1"];
const CODEX_SOURCES = new Set(CODEX_VERSIONS.map((v) => `codex-acp@${v}`));

function count(value: number | null | undefined) {
  return value != null && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Record the semantics at collection time, independent of later config changes. */
export function turnMetrics(result?: PromptResult) {
  const { usage, agentInfo, context } = result ?? {};
  const source = `codex-acp@${agentInfo?.version}`;
  const verified =
    agentInfo?.name === "@agentclientprotocol/codex-acp" &&
    CODEX_SOURCES.has(source);
  return {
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
  failed: number;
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
}

class Metric {
  samples = 0;
  sum = 0;

  add(value: number | null) {
    const tokens = count(value);
    if (tokens === undefined) return;
    this.samples++;
    this.sum += tokens;
    return tokens;
  }

  show(rows: number) {
    return this.samples
      ? `${this.sum} (${this.samples}/${rows})`
      : "unavailable";
  }
}

class Summary {
  rows = 0;
  errors = 0;
  chars = 0;
  legacy = 0;
  unverified = 0;
  verified = 0;
  contextSamples = 0;
  legacyPeak?: number;
  peak?: { used: number; size: number | null };
  input = new Metric();
  output = new Metric();
  total = new Metric();
  thought = new Metric();
  read = new Metric();
  write = new Metric();
  matched = 0;
  matchedReads = 0;
  matchedPrompt = 0;

  add(row: Sample) {
    this.rows++;
    this.errors += row.failed;
    this.chars += row.prompt_chars;
    const used = count(row.context_used);
    // Older rows can repeat a previous context and have no adapter identity.
    if (row.usage_source === null) {
      this.legacy++;
      if (used !== undefined)
        this.legacyPeak = Math.max(this.legacyPeak ?? 0, used);
      return;
    }
    if (used !== undefined) {
      this.contextSamples++;
      if (!this.peak || used > this.peak.used)
        this.peak = { used, size: row.context_size };
    }
    if (row.usage_source === "missing") return;
    if (!CODEX_SOURCES.has(row.usage_source)) {
      this.unverified++;
      return;
    }
    this.verified++;
    const input = this.input.add(row.input_tokens);
    const output = this.output.add(row.output_tokens);
    const total = this.total.add(row.total_tokens);
    this.thought.add(row.thought_tokens);
    const read = this.read.add(row.cached_read_tokens);
    const write = this.write.add(row.cached_write_tokens);

    // These Codex ACP versions subtract both cache components from input.
    // Require a complete, consistent partition on the very same prompt.
    if (
      input === undefined ||
      read === undefined ||
      write === undefined ||
      output === undefined
    )
      return;
    const prompt = input + read + write;
    if (prompt <= 0 || prompt + output !== total) return;
    this.matched++;
    this.matchedReads += read;
    this.matchedPrompt += prompt;
  }

  format(label: string) {
    const n = this.rows;
    if (!n) return `${label}: 0`;
    const missing = n - this.verified - this.unverified - this.legacy;
    const peak = this.peak
      ? `${this.peak.used} of ${this.peak.size ?? "?"} tokens`
      : "unavailable";
    const hit = this.matchedPrompt
      ? `${((100 * this.matchedReads) / this.matchedPrompt).toFixed(2)}% (${this.matchedReads}/${this.matchedPrompt} prompt tokens)`
      : "unavailable";
    return [
      `${label}: ${n} (${this.errors} errors) · prompt chars: ${this.chars}`,
      `Context peak: ${peak} (${this.contextSamples}/${n})`,
      ...(this.legacyPeak === undefined
        ? []
        : [`Legacy context peak: ${this.legacyPeak} tokens (may be stale)`]),
      `Usage: ${this.verified}/${n} verified, ${missing} missing, ${this.unverified} unverified, ${this.legacy} legacy`,
      `Tokens: input ${this.input.show(n)}, output ${this.output.show(n)}, total ${this.total.show(n)}`,
      `Thought: ${this.thought.show(n)} · cache read: ${this.read.show(n)}, write: ${this.write.show(n)}`,
      `Cache hit: ${hit} · matched ${this.matched}/${n}`,
    ].join("\n");
  }
}

export function telemetryReport(
  db: DatabaseSync,
  bot: string,
  chatId: string | null,
  hours: number,
  now: number,
) {
  // The read-only CLI may open a database before its first upgraded relay start.
  const columns = turnColumns(db);
  const optional = Object.keys(TELEMETRY_COLUMNS).map((name) =>
    columns.has(name) ? name : `NULL AS ${name}`,
  );
  const query =
    db.prepare(`SELECT kind, error IS NOT NULL AS failed, prompt_chars,
    context_used, context_size, input_tokens, output_tokens, total_tokens, ${optional.join(", ")}
    FROM turns WHERE bot=? AND started_at BETWEEN ? AND ?
    AND kind IN ('turn','handoff') ${chatId === null ? "" : "AND chat_id=?"}`);
  const turns = new Summary();
  const handoffs = new Summary();
  const all = new Summary();
  for (const row of query.iterate(
    bot,
    now - hours * 3_600_000,
    now,
    ...(chatId === null ? [] : [chatId]),
  )) {
    const sample = row as unknown as Sample;
    (sample.kind === "turn" ? turns : handoffs).add(sample);
    all.add(sample);
  }
  const scope = chatId === null ? `${bot}, all chats` : "this chat";
  return [
    `Telemetry · ${scope} · last ${hours}h`,
    ...(all.rows
      ? [
          `Token sums use verified Codex ACP only (${CODEX_VERSIONS.join(", ")}). Input excludes cache.`,
        ]
      : []),
    turns.format("Turns"),
    handoffs.format("Handoffs"),
    ...(turns.rows && handoffs.rows ? [all.format("Combined")] : []),
  ].join("\n\n");
}
