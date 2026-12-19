import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  checkMcpServers,
  describeMcpHealth,
  MCP_HEALTH_TIMEOUT_MS,
  packageRunner,
} from "./agents/mcp-health.js";
import {
  agentEnv,
  configPath,
  DEFAULT_TASK_TIMEOUT_MINUTES,
  inspectConfig,
  resolveRefs,
} from "./config.js";
import { resolveMemoryHarness } from "./memory/harness.js";
import { readSecret, secretKind } from "./secrets.js";
import { skillReadiness } from "./skills.js";

const SAMPLE_SIZE = 10;
const STUCK_MS = 5 * 60_000;
const HIDDEN = "recorded detail withheld";
const UNKNOWN_RUN_CAUSE =
  "Cause unavailable: unclassified stored diagnostic (details omitted).";
const configUsage = "Usage: fio doctor [--config fio.yaml] [--json]";

const runErrors = new Set([
  "Interrupted while running",
  "Could not persist task result",
  "Task stopped or private chat no longer authorized.",
  "Scheduled chat is no longer authorized.",
  "Scheduled tool permission denied.",
  "Empty agent response",
  "Agent returned no completion report.",
  "Agent task failed",
  "Agent repeated the task instead of providing a result.",
  "Task interrupted during shutdown.",
  "Agent task timed out.",
  "Agent request timed out.",
  "Agent session setup failed.",
  "Agent exited before completing the task.",
]);
const readinessReasons = new Set([
  "waiting for first successful poll",
  "shutdown",
  "poll loop error",
  "invalid poll response",
  "poll succeeded",
  "inbound delivery will retry",
  "poll conflict (HTTP 409)",
  "poll rate limited (HTTP 429)",
  "poll failed",
  "missing token",
  "token rejected",
  "missing API key",
  "API key rejected",
  "platform refused agent",
  "cursor could not be saved",
  "cursor could not be read",
  "invalid cursor file",
  "gateway startup failed",
]);

function unavailable(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT"
    ? ("missing" as const)
    : ("unreadable" as const);
}

function readFile(file: string) {
  if (!statSync(file).isFile()) throw new Error();
  return readFileSync(file, "utf8");
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function time(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(new Date(value).getTime()))
    return null;
  return new Date(value).toISOString();
}

function readReadiness(dataDir: string, names: ReadonlySet<string>) {
  let text: string;
  try {
    text = readFile(join(dataDir, "readiness.json"));
  } catch (error) {
    return { status: unavailable(error), gateways: [] };
  }
  try {
    const snapshot: unknown = JSON.parse(text);
    if (!object(snapshot) || !object(snapshot.gateways)) throw new Error();
    const { pid } = snapshot;
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid < 1 ||
      pid > 0x7fffffff
    )
      throw new Error();
    const gateways = Object.entries(snapshot.gateways).map(([name, value]) => {
      if (!object(value)) throw new Error();
      const { gateway, status, reason, since } = value;
      if (
        (gateway !== "telegram" && gateway !== "whatsapp_agent") ||
        (status !== "ready" && status !== "degraded" && status !== "stopped") ||
        typeof reason !== "string" ||
        typeof since !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(since) ||
        time(Date.parse(since)) !== since
      )
        throw new Error();
      return {
        bot: names.has(name) ? name : null,
        gateway,
        status,
        reason: readinessReasons.has(reason) ? reason : HIDDEN,
        since,
      };
    });
    let status: "present" | "stale" | "unknown" = "present";
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") status = "stale";
      else if (code !== "EPERM") status = "unknown";
    }
    return { status, gateways };
  } catch {
    return { status: "invalid" as const, gateways: [] };
  }
}

function runError(value: unknown) {
  if (typeof value !== "string" || !value) return null;
  const [diagnostic] = value.split("\n\n", 1);
  if (
    diagnostic ===
    "Could not run the task. Check the agent and its configuration."
  )
    return "Harness request failed (the original failure was not recorded).";
  const failedTool =
    /^Scheduled (?:(read|edit|execute|delete|move|search|fetch) )?tool: execution failed\.$/.exec(
      diagnostic,
    );
  if (failedTool)
    return failedTool[1]
      ? "Harness reported a failed " +
          failedTool[1] +
          " tool call (no tool error detail was recorded)."
      : "Harness reported a failed tool call (no tool error detail was recorded).";
  if (
    /^MCP credentials are unavailable for servers? \d+(?:, \d+)* in \/status\. Check this bot's MCP settings\.$/.test(
      diagnostic,
    )
  )
    return "Configured MCP credentials were unavailable.";
  const timeout = /^Agent task timed out after \d{1,4} min\./.exec(diagnostic);
  if (timeout)
    return /^(?: Last tool: (?:read|edit|execute|delete|move|search|fetch|think|switch_mode|other) \(\d{1,9} ms(?:, still running)?\)\.)?$/.test(
      diagnostic.slice(timeout[0].length),
    )
      ? diagnostic
      : timeout[0];
  if (
    runErrors.has(diagnostic) ||
    /^Agent stopped: (?:max_tokens|max_turn_requests|refusal|cancelled)$/.test(
      diagnostic,
    ) ||
    /^Agent stopped before completing the turn: (?:max_tokens|max_turn_requests|refusal|cancelled|unknown stop reason)\.$/.test(
      diagnostic,
    ) ||
    /^Could not run the task: (?:authentication required|resource not found|method not supported|invalid parameters|internal agent error|agent returned an error|ACP request failed)\.$/.test(
      diagnostic,
    ) ||
    /^Agent failed during (?:harness initialization|MCP setup|session setup|agent turn): (?:request timed out|requested model or effort could not be applied|could not prepare the configured MCP tools|agent exited or disconnected|authentication required|resource not found|method not supported|invalid parameters|internal agent error|agent returned an error|ACP request failed)\.$/.test(
      diagnostic,
    ) ||
    /^Agent returned no final response after a failed (?:(?:read|edit|execute|delete|move|search|fetch|think|switch_mode) )?tool call\.$/.test(
      diagnostic,
    ) ||
    /^Scheduled (?:(?:read|edit|execute|delete|move|search|fetch) )?tool: (?:permission denied|partial result|result rejected|execution unfinished)\.$/.test(
      diagnostic,
    )
  )
    return diagnostic;
  return UNKNOWN_RUN_CAUSE;
}

function readRunHistory(db: DatabaseSync, now: number) {
  try {
    const rows = db
      .prepare(
        `SELECT id, schedule_id, state, updated_at, duration_ms, error FROM agent_runs
       WHERE state IN ('failed', 'unverified', 'uncertain')
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(SAMPLE_SIZE);
    const hasTimeout = db
      .prepare(
        "SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='timeout_minutes'",
      )
      .get();
    const overdue = db
      .prepare(
        `SELECT id, schedule_id, updated_at FROM agent_runs WHERE state='running'
         AND updated_at <= ? - ${hasTimeout ? "coalesce(timeout_minutes, ?)" : "?"} * 60000
         ORDER BY updated_at ASC, id ASC LIMIT ?`,
      )
      .all(now, DEFAULT_TASK_TIMEOUT_MINUTES, SAMPLE_SIZE);
    return {
      status: "readable",
      overdue: overdue.map((row) => ({
        id: Number(row.id),
        scheduleId: Number(row.schedule_id),
        startedAt: time(row.updated_at),
      })),
      recent: rows.map((row) => ({
        id: Number(row.id),
        scheduleId: Number(row.schedule_id),
        state:
          row.state === "failed" || row.state === "unverified"
            ? row.state
            : "uncertain",
        updatedAt: time(row.updated_at),
        durationMs:
          typeof row.duration_ms === "number" &&
          Number.isSafeInteger(row.duration_ms) &&
          row.duration_ms >= 0
            ? row.duration_ms
            : null,
        error: runError(row.error),
      })),
    } as const;
  } catch {
    return { status: "unavailable", recent: [] } as const;
  }
}

function readOutbox(db: DatabaseSync, now: number) {
  try {
    const cutoff = now - STUCK_MS;
    const counts = db
      .prepare(
        `SELECT count(*) FILTER (WHERE state='pending') AS pending,
              count(*) FILTER (WHERE state='sending') AS sending,
              count(*) FILTER (WHERE state='sending' AND updated_at<=?) AS stuck
       FROM outbox WHERE state IN ('pending', 'sending')`,
      )
      .get(cutoff)!;
    const items = db
      .prepare(
        `SELECT id, state, updated_at FROM outbox
       WHERE state='pending' OR (state='sending' AND updated_at<=?)
       ORDER BY state DESC, updated_at, id LIMIT ?`,
      )
      .all(cutoff, SAMPLE_SIZE);
    return {
      status: "readable",
      pending: Number(counts.pending),
      sending: Number(counts.sending),
      stuck: Number(counts.stuck),
      items: items.map((row) => ({
        id: Number(row.id),
        status: row.state === "sending" ? "stuck" : "pending",
        updatedAt: time(row.updated_at),
      })),
    } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
}

function readDatabase(dataDir: string, now: number) {
  const file = join(dataDir, "fio.sqlite");
  try {
    if (!statSync(file).isFile()) throw new Error();
    const wal = existsSync(file + "-wal");
    const shm = existsSync(file + "-shm");
    const journal = existsSync(file + "-journal");
    // A normal WAL reader may create sidecars in an idle data directory.
    // Use an immutable connection only for a checkpointed database.
    if (wal !== shm) return { status: "sidecars-unavailable" } as const;
    const immutable = !wal && !journal;
    const uri = pathToFileURL(file);
    if (immutable) uri.searchParams.set("immutable", "1");
    const db = new DatabaseSync(immutable ? uri.href : file, {
      readOnly: true,
    });
    try {
      db.prepare("SELECT count(*) FROM sqlite_schema").get();
      const runs = readRunHistory(db, now);
      const outbox = readOutbox(db, now);
      if (
        immutable &&
        ["-wal", "-shm", "-journal"].some((suffix) => existsSync(file + suffix))
      )
        return { status: "changed-during-check" } as const;
      return { status: "readable", runs, outbox } as const;
    } finally {
      db.close();
    }
  } catch (error) {
    return { status: unavailable(error) };
  }
}

type Config = ReturnType<typeof inspectConfig>;

function configStatus(file: string, env: NodeJS.ProcessEnv) {
  let text: string;
  try {
    text = readFile(file);
  } catch (error) {
    return {
      status: unavailable(error),
      privateHosts: { status: "unknown" },
    } as const;
  }
  try {
    const config = inspectConfig(text, {
      baseDir: dirname(file),
      env,
      configFile: file,
    });
    return {
      status: config.errors.some((errors) => errors.length)
        ? "invalid"
        : "valid",
      privateHosts: { status: "valid", count: config.mcpPrivateHosts.length },
      config,
    } as const;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const invalidHosts = message.startsWith(
      "Invalid config:\n- mcp_private_hosts ",
    );
    const issue =
      message === "Invalid config: could not parse YAML"
        ? "yaml"
        : invalidHosts
          ? "private-hosts"
          : "structure-or-path";
    return {
      status: "invalid",
      issue,
      privateHosts: { status: invalidHosts ? "invalid" : "unknown" },
    } as const;
  }
}

function missingSettings(
  bot: Config["bots"][number],
  dataDir: string,
  env: NodeJS.ProcessEnv,
) {
  const missing = new Set<string>();
  let savedCredentialUnavailable = false;
  function check(name: string) {
    if (secretKind(name)) {
      try {
        readSecret(dataDir, name);
      } catch {
        savedCredentialUnavailable = true;
      }
    } else if (!Object.hasOwn(env, name) || !env[name]?.trim()) {
      missing.add(name);
    }
  }
  if (bot.channel && bot.channel.type !== "console")
    check(bot.channel.tokenEnv);
  for (const value of Object.values(bot.agent.env))
    resolveRefs(value, env, check);
  for (const server of bot.mcpServers) {
    if (server.type === "http") {
      if (server.bearerEnv) check(server.bearerEnv);
      for (const name of Object.values(server.headersEnv)) check(name);
    } else if (server.type !== "executor") {
      for (const value of Object.values(server.env))
        resolveRefs(value, env, check);
    }
  }
  return { missingEnv: [...missing].sort(), savedCredentialUnavailable };
}

function checkHarness(
  bot: Config["bots"][number],
  config: Config,
  env: NodeJS.ProcessEnv,
) {
  const { command, cwd } = bot.agent;
  if (packageRunner(command)) return "unchecked";
  return new Promise<"responded" | "missing" | "failed" | "timeout">((done) => {
    try {
      const { PATH } = agentEnv(bot, config.bots, env);
      const child = spawn(command, ["--version"], {
        cwd: statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
          ? cwd
          : undefined,
        env: { PATH, SystemRoot: env.SystemRoot },
        stdio: "ignore",
        timeout: MCP_HEALTH_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        done(error.code === "ENOENT" ? "missing" : "failed");
      });
      child.once("exit", (code, signal) => {
        done(
          code === 0
            ? "responded"
            : signal === "SIGKILL"
              ? "timeout"
              : "failed",
        );
      });
    } catch {
      done("failed");
    }
  });
}

async function checkBots(config: Config | undefined, env: NodeJS.ProcessEnv) {
  if (!config) return [];
  return Promise.all(
    config.bots.map(async (bot, index) => {
      const summary = {
        bot: /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(bot.name) ? bot.name : null,
        enabled: bot.enabled,
        configProblems: config.errors[index].length,
        gateway: bot.channel?.type ?? "none",
        ...missingSettings(bot, config.dataDir, env),
      };
      if (summary.configProblems)
        return {
          ...summary,
          status: "invalid",
          ...(config.errors[index].some((issue) =>
            issue.startsWith(`bots[${index}].skills`),
          ) && { skillsConfigInvalid: true }),
        } as const;
      const runtimeEnv = agentEnv(bot, config.bots, env);
      const review = resolveMemoryHarness(bot, runtimeEnv);
      const [harness, mcp] = await Promise.all([
        checkHarness(bot, config, env),
        checkMcpServers(bot.mcpServers, {
          botName: bot.name,
          dataDir: config.dataDir,
          env,
          cwd: bot.agent.cwd,
          oauth: { privateHosts: config.mcpPrivateHosts },
          readOnly: true,
        }),
      ]);
      return {
        ...summary,
        status: "checked",
        harness,
        ...(bot.skills && {
          skills: skillReadiness(bot.skills, runtimeEnv, bot.agent.cwd),
        }),
        memoryReview: review.run
          ? { status: "configured" }
          : { status: "off", reason: review.reason },
        mcp: mcp.map(({ health }, index) => ({ server: index + 1, ...health })),
      } as const;
    }),
  );
}

async function diagnose(file: string, env: NodeJS.ProcessEnv) {
  const dataDir = resolve(dirname(file), env.FIO_DATA_DIR ?? "data");
  const result = configStatus(file, env);
  const config = "config" in result ? result.config : undefined;
  const bots = await checkBots(config, env);
  const names = new Set(bots.flatMap(({ bot }) => (bot ? [bot] : [])));
  return {
    config: {
      status: result.status,
      ...("issue" in result ? { issue: result.issue } : {}),
      mcpPrivateHosts: result.privateHosts,
    },
    readiness: readReadiness(dataDir, names),
    sqlite: readDatabase(dataDir, Date.now()),
    bots,
  };
}

function format(report: Awaited<ReturnType<typeof diagnose>>) {
  const { config, readiness, sqlite, bots } = report;
  const hosts = config.mcpPrivateHosts;
  const lines = [
    "Fio doctor",
    `fio.yaml: ${config.status}${config.issue ? ` (${config.issue})` : ""}`,
    `mcp_private_hosts: ${hosts.status}${"count" in hosts ? ` (${hosts.count} configured)` : ""}`,
    `readiness.json: ${readiness.status}`,
  ];
  for (const entry of readiness.gateways)
    lines.push(
      `  ${entry.bot === null ? "Unmatched bot" : `Bot ${entry.bot}`} (${entry.gateway}): ${entry.status} (${entry.reason}, since ${entry.since})`,
    );
  lines.push(`fio.sqlite: ${sqlite.status}`);
  if (sqlite.status === "readable") {
    const { runs, outbox } = sqlite;
    lines.push(
      `  Smart Cron runs: ${runs.status === "readable" ? `${runs.recent.length} recent failed, unverified or uncertain` : runs.status}`,
    );
    for (const run of runs.recent)
      lines.push(
        `    #${run.id} (schedule #${run.scheduleId}) ${run.state}${run.durationMs !== null ? ` after ${run.durationMs / 1000}s` : ""}${run.updatedAt ? ` at ${run.updatedAt}` : ""}: ${run.error ?? "Cause was not recorded."}`,
      );
    if (runs.status === "readable")
      for (const run of runs.overdue)
        lines.push(
          `    #${run.id} still running past its timeout (schedule #${run.scheduleId}${run.startedAt ? `, started at ${run.startedAt}` : ""})`,
        );
    lines.push(
      `  Outbox: ${outbox.status === "readable" ? `${outbox.pending} pending, ${outbox.sending} sending (${outbox.stuck} stuck for at least 5 min)` : outbox.status}`,
    );
    if (outbox.status === "readable" && outbox.items.length)
      lines.push(
        `    ${outbox.items.map((item) => `#${item.id} ${item.status}`).join(", ")}`,
      );
  }
  for (const bot of bots) {
    lines.push(
      `Bot ${bot.bot ?? "(invalid name)"} (${bot.gateway}${bot.enabled ? "" : ", disabled"}):`,
    );
    lines.push(
      `  Missing environment variables: ${bot.missingEnv.join(", ") || "none"}`,
    );
    if (bot.savedCredentialUnavailable)
      lines.push("  A saved credential is unavailable");
    if (bot.status === "invalid") {
      lines.push(
        `  ${bot.configProblems} configuration problem(s); probes skipped`,
      );
      if (bot.skillsConfigInvalid)
        lines.push(
          "  Skills: invalid settings. Open fio setup → Bots → Skills and check the catalog names and enabled setting.",
        );
      continue;
    }
    lines.push(`  Harness: ${bot.harness}`);
    if (bot.skills) {
      lines.push(
        `  Skills: ${bot.skills.enabled ? "enabled" : "disabled"} (${bot.skills.entries.length} configured)`,
      );
      for (const skill of bot.skills.entries)
        lines.push(
          `    ${skill.name ?? "(invalid name)"}: ${skill.ready ? "ready" : skill.issues.join(" ")}`,
        );
    }
    lines.push(
      bot.memoryReview.status === "configured"
        ? "  Model review: configured (login not checked)"
        : `  Model review: off — ${bot.memoryReview.reason}`,
    );
    if (!bot.mcp.length) lines.push("  MCP: none configured");
    for (const server of bot.mcp)
      lines.push(`  MCP #${server.server}: ${describeMcpHealth(server)}`);
  }
  return lines.join("\n");
}

export async function doctor(args: string[]) {
  let values: { config?: string; json?: boolean; help?: boolean };
  try {
    const parsed = parseArgs({
      args,
      tokens: true,
      options: {
        config: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (
      parsed.tokens.length !== Object.keys(values).length ||
      values.config === ""
    )
      throw new Error();
  } catch {
    throw new Error(configUsage);
  }
  if (values.help) {
    console.log(configUsage);
    return;
  }
  const env = process.env;
  const file = configPath(
    values.config === undefined ? [] : ["--config", values.config],
    env,
    process.cwd(),
  );
  const report = await diagnose(file, env);
  console.log(values.json ? JSON.stringify(report, null, 2) : format(report));
}
