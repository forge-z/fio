import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { AcpAgent, AgentExited } from "./agents/acp.js";
import { acpFailureReason, AgentTimeout } from "./agents/errors.js";
import { runtimeServers } from "./agents/mcp.js";
import {
  ChoiceError,
  SessionSetupError,
  type Choices,
} from "./agents/options.js";
import {
  agentEnv,
  inspectConfig,
  parseConfig,
  parseConfigDocument,
  type BotConfig,
  type FioConfig,
} from "./config.js";
import { PRESETS } from "./harnesses.js";
import {
  buildHarnessCatalog,
  currentHarnessChoice,
  formatCurrentHarness,
  formatHarnessList,
  harnessKey,
  resolveHarnessSelection,
  type HarnessCatalog,
} from "./harness-selector.js";
import {
  authGuidance,
  checkCommand,
  publish,
  rejectAliases,
} from "./manage.js";
import { listProfiles } from "./profiles.js";
import { probeStatus, STATUS_TIMEOUT_MS } from "./profile-login.js";
import {
  requestRestart,
  RestartUnknown,
  SwitchBusy,
  type HarnessSwitchRequest,
} from "./restart.js";
import { legacyHarnessKey } from "./store.js";

export {
  buildHarnessCatalog,
  currentHarnessChoice,
  formatCurrentHarness,
  formatHarnessList,
  harnessKey,
  resolveHarnessSelection,
  type HarnessAgentSpec,
  type HarnessCatalog,
  type HarnessChoice,
  type HarnessGroup,
  type HarnessSelectionResult,
} from "./harness-selector.js";

/**
 * Manual harness switching for one bot: list the installed managed
 * accounts, validate a target (start, authentication, MCP attachment,
 * saved model choices) without prompting it, then replace only the bot's
 * `agent.command/args/env/model/effort` and restart. Never automatic.
 *
 * Sessions and chat model choices are keyed by `harnessKey` in SQLite, so
 * each provider account resumes its own sessions after a switch back.
 */

/** Every message is written by Fio. Agent diagnostics are never included. */
export class HarnessSwitchError extends Error {}

function catalogFor(
  config: Pick<FioConfig, "dataDir" | "bots"> & {
    configFile?: string;
    reservedPaths?: readonly string[];
  },
  accountsDir?: string,
): HarnessCatalog {
  let profiles: ReturnType<typeof listProfiles>;
  try {
    profiles = listProfiles(accountsDir ?? config.dataDir, config.bots, {
      configFile: config.configFile,
      reservedPaths: config.reservedPaths,
    });
  } catch {
    throw new HarnessSwitchError(
      "Managed profiles unavailable. Check the profile index and storage paths in fio setup.",
    );
  }
  return buildHarnessCatalog(profiles);
}

export interface SwitchOptions {
  configFile: string;
  bot: string;
  env?: Record<string, string | undefined>;
  /** Where installed accounts are read from (read-only). Defaults to the
   * config's data directory; the opt-in live smoke uses a disposable one. */
  accountsDir?: string;
}

function load({
  configFile,
  bot,
  env = process.env,
  accountsDir,
}: SwitchOptions) {
  let original: string;
  let config: ReturnType<typeof inspectConfig>;
  try {
    original = readFileSync(configFile, "utf8");
    config = inspectConfig(original, {
      baseDir: dirname(configFile),
      env,
      configFile,
    });
    if (config.errors.flat().length) throw new Error();
  } catch {
    throw new HarnessSwitchError(
      "Cannot read the configuration. Check it with fio setup.",
    );
  }
  const index = config.bots.findIndex((item) => item.name === bot);
  if (index < 0) throw new HarnessSwitchError("Unknown bot.");
  const authDir = accountsDir ?? config.dataDir;
  const catalog = catalogFor(config, accountsDir);
  const currentChoice = currentHarnessChoice(catalog, config.bots[index].agent);
  const current =
    currentChoice?.key ?? harnessKey(config.bots[index].agent, authDir);
  return { original, config, index, catalog, current, currentChoice };
}

function telegramChoiceLabel(choice: {
  profileName?: string;
  harnessLabel: string;
}) {
  return choice.profileName ?? choice.harnessLabel;
}

export function formatTelegramHarnessList(state: HarnessPickerState) {
  const lines = [`Harness for ${state.bot}:`];
  if (!state.options.some((o) => o.current))
    lines.push("• custom ACP agent (current, not managed)");
  for (const choice of state.options)
    lines.push(`• ${choice.label}${choice.current ? " (current)" : ""}`);
  if (!state.options.length)
    lines.push("No harness accounts configured. Use fio setup.");
  lines.push("Switch: /harness use <harness>");
  return lines.join("\n");
}

function formatTelegramCurrentHarness(
  catalog: HarnessCatalog,
  currentKey: string,
): string {
  const choice = currentHarnessChoice(catalog, currentKey);
  if (!choice) return "Current harness: custom ACP agent (not managed)";
  const tag = telegramChoiceLabel(choice);
  return tag === choice.harnessLabel
    ? `Current harness: ${tag}`
    : `Current harness: ${tag} (${choice.harnessLabel})`;
}

export function describeHarnesses(options: SwitchOptions) {
  const { config, index, catalog, current } = load(options);
  return formatHarnessList(catalog, {
    bot: config.bots[index].name,
    currentKey: current,
  });
}

export function currentHarness(
  options: SwitchOptions & { telegram?: boolean },
) {
  const { catalog, current } = load(options);
  if (options.telegram) return formatTelegramCurrentHarness(catalog, current);
  return formatCurrentHarness(catalog, current);
}

export interface HarnessPickerOption {
  key: string;
  selector: string;
  target: string;
  label: string;
  current: boolean;
  legacy: boolean;
}

export interface HarnessPickerState {
  bot: string;
  currentKey: string;
  options: HarnessPickerOption[];
}

function disambiguatePickerLabels(items: HarnessPickerOption[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = item.label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of items) {
    if ((counts.get(item.label.toLowerCase()) ?? 0) > 1 && item.legacy) {
      item.label = `${item.label} (default)`;
    }
  }
  const seen = new Map<string, number>();
  for (const item of items) {
    const key = item.label.toLowerCase();
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) item.label = `${item.label} (${n})`;
  }
  return items;
}

function buildPickerOptions(
  loaded: ReturnType<typeof load>,
  unboundAllowed?: ReadonlySet<string>,
): HarnessPickerState {
  const { config, index, catalog, current } = loaded;
  const items: HarnessPickerOption[] = [];
  for (const group of catalog.groups) {
    for (const choice of group.named) {
      items.push({
        key: choice.key,
        selector: choice.selector,
        target: choice.selector,
        label: choice.profileName ?? choice.harnessLabel,
        current: choice.key === current,
        legacy: false,
      });
    }
    if (group.legacy) {
      const bound =
        group.legacy.key === current ||
        config.bots.some(
          (b) =>
            currentHarnessChoice(catalog, b.agent)?.key === group.legacy!.key,
        );
      if (bound || unboundAllowed?.has(group.legacy.key)) {
        items.push({
          key: group.legacy.key,
          selector: group.legacy.selector,
          target: `legacy:${group.legacy.preset}`,
          label: group.legacy.profileName ?? group.legacy.harnessLabel,
          current: group.legacy.key === current,
          legacy: true,
        });
      }
    }
  }
  return {
    bot: config.bots[index].name,
    currentKey: current,
    options: disambiguatePickerLabels(items),
  };
}

/** Local inventory only. Unlike the picker, do not run login checks to
 * discover unbound defaults, validate targets or claim they have quota. */
export function recoveryInventory(options: SwitchOptions, running: BotConfig) {
  const loaded = load(options);
  const { catalog, config, index, current } = loaded;
  const configured = config.bots[index];
  if (
    harnessChanged(running, configured, options.accountsDir ?? config.dataDir)
  )
    throw new HarnessSwitchError(
      "The running harness differs from the configuration. Check /status and fio setup before switching.",
    );
  assertNoCustomAgentEnv(configured, catalog);
  const others = buildPickerOptions(loaded).options.filter((o) => !o.current);
  const labels = others.slice(0, 8).map((o) => {
    const name = currentHarnessChoice(catalog, o.key)?.harnessLabel;
    return name && name !== o.label ? `${o.label} (${name})` : o.label;
  });
  if (others.length > labels.length) labels.push("…");
  return [
    formatTelegramCurrentHarness(catalog, current),
    labels.length
      ? `Other configured accounts (not checked): ${labels.join(", ")}`
      : "No other configured accounts found locally.",
  ].join("\n");
}

export async function harnessPickerChoicesAsync(
  options: SwitchOptions,
): Promise<HarnessPickerState> {
  const loaded = load(options);
  const { config, index, catalog, current } = loaded;
  const bot = config.bots[index];
  const unboundAllowed = new Set<string>();
  let probed = false;
  for (const group of catalog.groups) {
    if (
      (group.preset !== "claude" && group.preset !== "codex") ||
      !group.legacy
    )
      continue;
    const bound =
      group.legacy.key === current ||
      config.bots.some(
        (b) =>
          currentHarnessChoice(catalog, b.agent)?.key === group.legacy!.key,
      );
    if (bound) continue;
    probed = true;
    try {
      const candidateBot: BotConfig = {
        ...bot,
        agent: {
          ...bot.agent,
          command: group.legacy.agent.command,
          args: [...group.legacy.agent.args],
          env: { ...group.legacy.agent.env },
        },
      };
      const processEnv = agentEnv(
        candidateBot,
        config.bots,
        options.env ?? process.env,
      );
      const { command, cwd } = candidateBot.agent;
      const signedIn =
        group.preset === "claude"
          ? (await checkClaudeAuth(
              command,
              cwd,
              processEnv,
              STATUS_TIMEOUT_MS,
            )) === "authenticated"
          : (await probeStatus(
              dirname(command),
              "codex",
              processEnv,
              performance.now() + STATUS_TIMEOUT_MS,
              cwd,
            )) === "Signed in";
      if (signedIn) {
        unboundAllowed.add(group.legacy.key);
      }
    } catch {
      // Fail closed: never offer unbound default without verified auth.
    }
  }
  return buildPickerOptions(probed ? load(options) : loaded, unboundAllowed);
}

// Saved YAML model/effort defaults per bot and harness account.
const defaultsKey = (bot: string, key: string) =>
  `harness-defaults:${bot}:${key}`;

function withDb<T>(dataDir: string, work: (db: DatabaseSync) => T) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Never use Store here: its startup recovery is for the running process.
  const db = new DatabaseSync(join(dataDir, "fio.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    );
    return work(db);
  } finally {
    db.close();
  }
}

export function savedDefaults(
  dataDir: string,
  bot: string,
  key: string,
): Choices {
  if (!existsSync(join(dataDir, "fio.sqlite"))) return {};
  return withDb(dataDir, (db) => {
    const row = db
      .prepare("SELECT value FROM kv WHERE key=?")
      .get(defaultsKey(bot, key)) as { value: string } | undefined;
    try {
      const value = row ? JSON.parse(row.value) : {};
      return {
        ...(typeof value.model === "string" ? { model: value.model } : {}),
        ...(typeof value.effort === "string" ? { effort: value.effort } : {}),
      };
    } catch {
      return {};
    }
  });
}

function saveOutgoing(dataDir: string, bot: string, key: string, c: Choices) {
  withDb(dataDir, (db) => {
    db.prepare(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(
      defaultsKey(bot, key),
      JSON.stringify({ model: c.model, effort: c.effort }),
    );
    // Rows from before profile tracking belong to the first outgoing
    // account, even if Fio is not running to bind them before the switch.
    db.prepare("INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)").run(
      legacyHarnessKey(bot),
      key,
    );
  });
}

function memoryServer(bot: BotConfig): acp.McpServerStdio {
  const source = import.meta.url.endsWith(".ts");
  const script = fileURLToPath(
    new URL(`./memory/mcp-server.${source ? "ts" : "js"}`, import.meta.url),
  );
  const args = source
    ? ["--import", import.meta.resolve("tsx"), script]
    : [script];
  args.push("--dir", bot.memoryDir);
  if (bot.timezone) args.push("--timezone", bot.timezone);
  return { name: "fio-memory", command: process.execPath, args, env: [] };
}

function piVersion(agent: AcpAgent, command: string) {
  const name = agent.info?.name.replace(/^@[^/]+\//, "");
  if (name === "pi-acp") return agent.info!.version;
  // The installed package is authoritative when the adapter reports another name.
  if (basename(command) !== PRESETS.pi.bin) return;
  try {
    const file = join(dirname(command), "..", "pi-acp", "package.json");
    return JSON.parse(readFileSync(file, "utf8")).version as string;
  } catch {
    return;
  }
}

const PI_NO_MCP_FORWARDING = new Set(["0.0.36"]);
const CLAUDE_AUTH_TIMEOUT_MS = 10_000;
const MAX_AUTH_OUTPUT_BYTES = 16_384;

export type ClaudeAuthStatus =
  "authenticated" | "unauthenticated" | "timeout" | "failed";

/** Checks the sibling installed `claude` CLI with the exact filtered agent
 * environment and cwd. Never uses a shell, never logs output, fails closed. */
export function checkClaudeAuth(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = CLAUDE_AUTH_TIMEOUT_MS,
): Promise<ClaudeAuthStatus> {
  const cli = join(dirname(command), "claude");
  return new Promise((resolveStatus) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: ClaudeAuthStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStatus(status);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cli, ["auth", "status", "--json"], {
        cwd,
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch {
      finish("failed");
      return;
    }
    const stdout = child.stdout;
    const stderr = child.stderr;
    const kill = () => {
      if (child.pid) {
        try {
          if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
        }
      }
      stdout?.destroy();
      stderr?.destroy();
    };
    if (!stdout || !stderr) {
      kill();
      finish("failed");
      return;
    }
    timer = setTimeout(() => {
      kill();
      finish("timeout");
    }, timeoutMs);
    let size = 0;
    const stdoutChunks: Buffer[] = [];
    const onError = () => {
      kill();
      finish("failed");
    };
    child.once("error", onError);
    stdout.once("error", onError);
    stderr.once("error", onError);
    stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_AUTH_OUTPUT_BYTES) {
        kill();
        finish("failed");
        return;
      }
      stdoutChunks.push(chunk);
    });
    stderr.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_AUTH_OUTPUT_BYTES) {
        kill();
        finish("failed");
      }
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      if (signal !== null) {
        finish("failed");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.concat(stdoutChunks).toString("utf8").trim(),
        );
      } catch {
        finish("failed");
        return;
      }
      const loggedIn =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as { loggedIn?: unknown }).loggedIn
          : undefined;
      if (code === 0 && loggedIn === true) {
        finish("authenticated");
        return;
      }
      if (loggedIn === false) {
        finish("unauthenticated");
        return;
      }
      finish("failed");
    });
  });
}

/** Starts the target once and opens two throwaway sessions: one without MCP
 * (authentication) and one with Fio's MCP servers. Never prompts. */
async function validate(
  bot: BotConfig,
  bots: readonly BotConfig[],
  env: Record<string, string | undefined>,
  dataDir: string,
  authDir: string,
  preset: string,
  handle: string,
  defaults: Choices,
  privateHosts: readonly string[],
  explicitChoices = false,
  signal?: AbortSignal,
) {
  try {
    checkCommand(bot.agent.command);
  } catch (error) {
    throw new HarnessSwitchError(
      error instanceof Error
        ? error.message
        : "MCP and agent setup require an installed executable. Package runners are disabled.",
    );
  }
  const processEnv = agentEnv(bot, bots, env);
  if (preset === "claude") {
    const authStatus = await checkClaudeAuth(
      bot.agent.command,
      bot.agent.cwd,
      processEnv,
    );
    if (authStatus !== "authenticated") {
      const guidance = authGuidance(bot, [...bots], authDir);
      if (authStatus === "unauthenticated")
        throw new HarnessSwitchError(guidance);
      if (authStatus === "timeout")
        throw new HarnessSwitchError(
          `Harness ${handle} did not answer an authentication check in time. ${guidance}`,
        );
      throw new HarnessSwitchError(
        `Harness ${handle} could not verify authentication. ${guidance}`,
      );
    }
  }
  const quiet = () => {};
  let agent: AcpAgent;
  try {
    agent = await AcpAgent.start({
      signal,
      command: bot.agent.command,
      args: bot.agent.args,
      cwd: bot.agent.cwd,
      env: processEnv,
      startTimeoutMs: 30_000,
      sessionTimeoutMs: 30_000,
      log: { info: quiet, warn: quiet, error: quiet },
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.cause instanceof RequestError &&
      error.cause.code === -32000
    )
      throw new HarnessSwitchError(authGuidance(bot, [...bots], authDir));
    throw new HarnessSwitchError(
      `Harness ${handle} did not start. Check its installation in fio setup.`,
    );
  }
  const failure = (error: unknown, fallback: string) => {
    if (error instanceof HarnessSwitchError) return error;
    if (error instanceof RequestError && error.code === -32000)
      return new HarnessSwitchError(authGuidance(bot, [...bots], authDir));
    if (error instanceof AgentExited)
      return new HarnessSwitchError(
        `Harness ${handle} exited during validation.`,
      );
    if (error instanceof AgentTimeout)
      return new HarnessSwitchError(
        `Harness ${handle} did not answer in time.`,
      );
    return new HarnessSwitchError(fallback);
  };
  try {
    const warnings: string[] = [];
    const pi = piVersion(agent, bot.agent.command);
    if (pi && PI_NO_MCP_FORWARDING.has(pi)) {
      if (bot.mcpServers.length > 0)
        throw new HarnessSwitchError(
          `pi-acp ${pi} does not forward MCP servers, and this bot has configured MCP servers. Remove them or choose another harness.`,
        );
      warnings.push(
        `Warning: pi-acp ${pi} does not forward MCP servers, so built-in Fio MCP tools (fio-memory, fio-web, fio-schedule, fio-files, fio-reactions) are unavailable; shared memory files are kept.`,
      );
    }
    if (
      bot.mcpServers.some((server) => server.type === "http") &&
      agent.capabilities.mcpCapabilities?.http !== true
    )
      throw new HarnessSwitchError(
        `Harness ${handle} does not support HTTP MCP servers, which this bot uses. Remove them or choose another harness.`,
      );
    try {
      const { sessionId } = await agent.newSession(bot.agent.cwd, [], signal);
      await agent.closeSession(sessionId);
    } catch (error) {
      throw failure(
        error,
        `Harness ${handle} could not open a session. Check its login and installation.`,
      );
    }
    let servers: acp.McpServer[];
    try {
      servers = [
        memoryServer(bot),
        ...(await runtimeServers(
          bot.mcpServers,
          agent.capabilities,
          env,
          dataDir,
          {
            botName: bot.name,
            proxy: agent.mcpProxy,
            signal,
            shutdown: signal,
            privateHosts,
          },
        )),
      ];
    } catch (error) {
      throw new HarnessSwitchError(
        error instanceof SessionSetupError
          ? `MCP check failed: ${error.message}.`
          : "MCP check failed. Check this bot's MCP settings.",
      );
    }
    let sessionId: string;
    try {
      ({ sessionId } = await agent.newSession(bot.agent.cwd, servers, signal));
    } catch (error) {
      throw failure(
        error,
        `Harness ${handle} failed during session/new with MCP enabled (${acpFailureReason(error)}). Nothing was changed.`,
      );
    }
    try {
      if (defaults.model !== undefined || defaults.effort !== undefined)
        await agent.choose(sessionId, defaults);
    } catch (error) {
      if (!(error instanceof ChoiceError))
        throw failure(
          error,
          `Harness ${handle} failed while checking saved model choices.`,
        );
      // Only automatically restored defaults may be discarded on a switch.
      if (explicitChoices)
        throw new HarnessSwitchError(
          `Harness ${handle} failed while checking the selected options. ${error.message} Nothing was changed.`,
        );
      warnings.push(
        `Saved model/effort defaults for ${handle} were not accepted and were cleared.`,
      );
      defaults = {};
    } finally {
      await agent.closeSession(sessionId);
    }
    const notice = warnings.length ? " " + warnings.join(" ") : "";
    return { defaults, notice, warnings };
  } finally {
    await agent.close();
  }
}

const inProgress = new Set<string>();

function assertNoCustomAgentEnv(bot: BotConfig, catalog: HarnessCatalog) {
  // agent.env is replaced with the target's; never drop the user's own keys.
  const managed = currentHarnessChoice(catalog, bot.agent)?.agent.env ?? {};
  if (Object.keys(bot.agent.env).some((name) => !Object.hasOwn(managed, name)))
    throw new HarnessSwitchError(
      "This bot's agent.env has custom variables that a switch would remove. Move them out of agent.env, then retry. Nothing was changed.",
    );
}

export function harnessChanged(
  before: BotConfig,
  after: BotConfig,
  dataDir?: string,
) {
  return (
    harnessKey(before.agent, dataDir) !== harnessKey(after.agent, dataDir) ||
    before.agent.command !== after.agent.command ||
    JSON.stringify(before.agent.args) !== JSON.stringify(after.agent.args) ||
    JSON.stringify(before.agent.env) !== JSON.stringify(after.agent.env)
  );
}

export interface SetupSwitchOptions {
  configFile: string;
  before: BotConfig;
  after: BotConfig;
  explicitChoices?: boolean;
  bots: readonly BotConfig[];
  dataDir: string;
  mcpPrivateHosts?: readonly string[];
  reservedPaths?: readonly string[];
  env?: Record<string, string | undefined>;
  accountsDir?: string;
}

/** Validates an existing-bot harness change from guided setup with the same
 * lock, auth, MCP, custom-env and SQLite invariants as `prepareSwitch`. */
export async function prepareSetupSwitch(options: SetupSwitchOptions) {
  const lock = resolve(options.configFile);
  if (inProgress.has(lock))
    throw new HarnessSwitchError("A harness switch is already in progress.");
  inProgress.add(lock);
  let handedOff = false;
  let tempCwd: string | undefined;
  try {
    const env = options.env ?? process.env;
    const authDir = options.accountsDir ?? options.dataDir;
    let reservedPaths = options.reservedPaths;
    if (reservedPaths === undefined && existsSync(options.configFile)) {
      try {
        reservedPaths = inspectConfig(
          readFileSync(options.configFile, "utf8"),
          {
            baseDir: dirname(options.configFile),
            configFile: options.configFile,
            dataDir: options.dataDir,
            env,
            editing: true,
          },
        ).reservedPaths;
      } catch {
        throw new HarnessSwitchError(
          "Cannot read the configuration. Check it with fio setup.",
        );
      }
    }
    let profiles: ReturnType<typeof listProfiles>;
    try {
      profiles = listProfiles(authDir, options.bots, {
        configFile: options.configFile,
        reservedPaths,
      });
    } catch {
      throw new HarnessSwitchError(
        "Managed profiles unavailable. Check the profile index and storage paths in fio setup.",
      );
    }
    const catalog = buildHarnessCatalog(profiles);
    const current =
      currentHarnessChoice(catalog, options.before.agent)?.key ??
      harnessKey(options.before.agent, authDir);
    assertNoCustomAgentEnv(options.before, catalog);
    const targetChoice = currentHarnessChoice(catalog, options.after.agent);
    const targetKey =
      targetChoice?.key ?? harnessKey(options.after.agent, authDir);
    if (
      !targetChoice &&
      (options.after.agent.env.FIO_PROFILE !== undefined ||
        targetKey.startsWith("default:"))
    )
      throw new HarnessSwitchError(
        "Managed profiles unavailable. Check the profile index and storage paths in fio setup.",
      );
    const preset =
      targetChoice?.preset ??
      (basename(options.after.agent.command) === PRESETS.claude.bin
        ? "claude"
        : "");
    const handle = targetChoice?.selector ?? "custom ACP agent";
    const label = targetChoice?.label ?? "custom ACP agent";
    const outgoing: Choices = {
      model: options.before.agent.model,
      effort: options.before.agent.effort,
    };
    const requested: Choices = {
      ...(options.after.agent.model !== undefined
        ? { model: options.after.agent.model }
        : {}),
      ...(options.after.agent.effort !== undefined
        ? { effort: options.after.agent.effort }
        : {}),
    };
    if (
      lstatSync(options.after.agent.cwd, { throwIfNoEntry: false }) ===
      undefined
    )
      tempCwd = mkdtempSync(join(tmpdir(), "fio-switch-"));
    const probe = tempCwd
      ? {
          ...options.after,
          agent: { ...options.after.agent, cwd: tempCwd },
          reservedTokenEnvs: options.after.reservedTokenEnvs,
        }
      : options.after;
    const { defaults, notice, warnings } = await validate(
      probe,
      options.bots,
      env,
      options.dataDir,
      authDir,
      preset,
      handle,
      requested,
      options.mcpPrivateHosts ?? [],
      options.explicitChoices,
    );
    let released = false;
    const release = () => {
      if (!released) inProgress.delete(lock);
      released = true;
    };
    handedOff = true;
    return {
      handle,
      label,
      defaults,
      defaultsCleared: defaults !== requested,
      warnings,
      summary: `Harness switched to ${handle} (${label}).${notice}`,
      saveOutgoing() {
        try {
          saveOutgoing(options.dataDir, options.before.name, current, outgoing);
        } catch {
          throw new HarnessSwitchError(
            "Could not save the current harness defaults. Check the data directory. Nothing was changed.",
          );
        }
      },
      release,
    };
  } finally {
    if (tempCwd) rmSync(tempCwd, { recursive: true, force: true });
    if (!handedOff) inProgress.delete(lock);
  }
}

export interface PrepareOptions extends SwitchOptions {
  signal?: AbortSignal;
  target: string;
  /** Explicitly opt into the pre-existing default account for `target`. */
  legacy?: boolean;
  /** Format switch result, notices and errors for Telegram using literal tags. */
  telegramDisplay?: boolean;
  /** Optional disambiguated Telegram display label (e.g. from the picker). */
  displayLabel?: string;
  /** Applies the saved configuration for this bot. Rejects on failure. */
  restart: (request: HarnessSwitchRequest) => Promise<void>;
  /** True while turns, queues or scheduled tasks are running. */
  busy?: () => boolean;
}

/** Validates without changing anything durable. The caller must call
 * `apply` or `cancel`, which releases the config-file switch lock. */
export async function prepareSwitch(options: PrepareOptions) {
  const lock = resolve(options.configFile);
  if (inProgress.has(lock))
    throw new HarnessSwitchError("A harness switch is already in progress.");
  inProgress.add(lock);
  let handedOff = false;
  try {
    if (options.busy?.())
      throw new HarnessSwitchError(
        "The bot is busy. Wait for running turns and tasks to finish, or use /stop, then retry.",
      );
    const env = options.env ?? process.env;
    const { original, config, index, catalog, current, currentChoice } =
      load(options);
    const selected = resolveHarnessSelection(catalog, options.target, {
      legacy: options.legacy,
    });
    if (!selected.ok) throw new HarnessSwitchError(selected.message);
    const target = selected.choice;
    const telegram =
      options.telegramDisplay === true || options.displayLabel !== undefined;
    const displayHandle = telegram
      ? (options.displayLabel ?? telegramChoiceLabel(target))
      : target.selector;
    if (currentChoice && target.key === currentChoice.key)
      throw new HarnessSwitchError(`Already using ${displayHandle}.`);
    const bot = config.bots[index];
    assertNoCustomAgentEnv(bot, catalog);
    const outgoing = { model: bot.agent.model, effort: bot.agent.effort };
    const restored = savedDefaults(config.dataDir, bot.name, target.key);

    const doc = parseConfigDocument(original);
    try {
      rejectAliases(doc);
    } catch {
      throw new HarnessSwitchError(
        "Expand YAML aliases before switching harnesses.",
      );
    }
    const edit = (defaults: Choices) => {
      const path = ["bots", index, "agent"];
      for (const [name, value] of Object.entries(target.agent))
        doc.setIn([...path, name], doc.createNode(value));
      for (const field of ["model", "effort"] as const)
        if (defaults[field] === undefined) doc.deleteIn([...path, field]);
        else doc.setIn([...path, field], defaults[field]);
      const text = doc.toString();
      try {
        const next = parseConfig(text, {
          baseDir: dirname(options.configFile),
          env,
          configFile: options.configFile,
        });
        return { text, next };
      } catch {
        throw new HarnessSwitchError(
          "The switched configuration would be invalid. Nothing was changed.",
        );
      }
    };
    let candidate = edit(restored);
    const { defaults, notice, warnings } = await validate(
      candidate.next.bots[index],
      candidate.next.bots,
      env,
      config.dataDir,
      options.accountsDir ?? config.dataDir,
      target.preset,
      displayHandle,
      restored,
      candidate.next.mcpPrivateHosts,
      false,
      options.signal,
    );
    if (defaults !== restored) candidate = edit(defaults);
    const request: HarnessSwitchRequest = {
      bot: bot.name,
      beforeDigest: hash("sha256", original),
      afterDigest: hash("sha256", candidate.text),
    };

    let released = false;
    const release = () => {
      if (!released) inProgress.delete(lock);
      released = true;
    };
    handedOff = true;
    return {
      handle: displayHandle,
      selector: target.selector,
      label: target.label,
      warnings,
      cancel: release,
      async apply() {
        try {
          if (options.busy?.())
            throw new HarnessSwitchError(
              "The bot is busy. Wait for running turns and tasks to finish, or use /stop, then retry.",
            );
          try {
            saveOutgoing(config.dataDir, bot.name, current, outgoing);
          } catch {
            throw new HarnessSwitchError(
              "Could not save the current harness defaults. Check the data directory. Nothing was changed.",
            );
          }
          try {
            publish(
              options.configFile,
              original,
              candidate.text,
              undefined,
              false,
            );
          } catch {
            throw new HarnessSwitchError(
              "The configuration changed during the switch. Nothing was saved. Retry.",
            );
          }
          try {
            await options.restart(request);
          } catch (error) {
            // The running instance may still finish on the new harness.
            if (error instanceof RestartUnknown)
              throw new HarnessSwitchError(
                `Saved the switch to ${displayHandle}, but the running Fio did not confirm the restart. Outcome unknown: check the Fio logs before retrying.`,
              );
            try {
              publish(
                options.configFile,
                candidate.text,
                original,
                undefined,
                false,
              );
            } catch {
              throw new HarnessSwitchError(
                "Harness switch failed to apply, and the configuration could not be restored automatically. Check fio.yaml and its latest backup.",
              );
            }
            if (error instanceof SwitchBusy)
              throw new HarnessSwitchError(
                "The bot is busy. The previous configuration was restored and no message was replayed.",
              );
            throw new HarnessSwitchError(
              "Harness switch failed to apply. The previous configuration was restored and no message was replayed.",
            );
          }
          return telegram
            ? `Harness switched to ${displayHandle}.${notice}`
            : `Harness switched to ${target.selector} (${target.label}).${notice}`;
        } finally {
          release();
        }
      },
    };
  } finally {
    if (!handedOff) inProgress.delete(lock);
  }
}

const USAGE =
  "Usage: fio setup harness --bot <name> [--list | --use <harness> [--legacy]] [--config fio.yaml]";

/** `fio setup harness`. Uses the same validation as Telegram /harness. */
export async function harnessCli(file: string, argv: string[]) {
  let values: {
    bot?: string;
    list?: boolean;
    use?: string;
    legacy?: boolean;
    config?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        bot: { type: "string" },
        list: { type: "boolean" },
        use: { type: "string" },
        legacy: { type: "boolean" },
        config: { type: "string" },
      },
    }));
  } catch {
    throw new Error(USAGE);
  }
  if (
    !values.bot ||
    (values.list && values.use) ||
    (values.legacy && !values.use)
  )
    throw new Error(USAGE);
  const configFile = values.config ? resolve(values.config) : file;
  const options = { configFile, bot: values.bot };
  if (!values.use) {
    console.log(describeHarnesses(options));
    return;
  }
  let running = true;
  const { config } = load(options);
  const pending = await prepareSwitch({
    ...options,
    target: values.use,
    legacy: values.legacy,
    async restart(request) {
      try {
        await requestRestart(configFile, config.dataDir, request);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // No running instance: the saved change applies on the next start.
        if (
          code === "ENOENT" ||
          code === "ECONNREFUSED" ||
          (error instanceof Error &&
            error.message === "Restart authentication file missing.")
        )
          running = false;
        else throw error;
      }
    },
  });
  const message = await pending.apply();
  console.log(running ? message : message + " Start Fio to apply.");
}
