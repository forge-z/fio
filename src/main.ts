#!/usr/bin/env node
import { crmCLI } from "./crm/cli.js";
import { loadSoul } from "./soul.js";
import { SchedulerBusy } from "./schedule/schedules.js";
import { backup } from "./backups/cli.js";
import { hash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  prefixed,
  type Channel,
  type GatewayReadiness,
  type Logger,
} from "./channels/channel.js";
import { ConsoleChannel } from "./channels/console.js";
import { HeadlessChannel } from "./channels/headless.js";
import { localTranscriber } from "./files/transcribe.js";
import { TelegramChannel } from "./channels/telegram.js";
import { checkAgentKey } from "./channels/whatsapp-agent-api.js";
import { WhatsAppAgentGateway } from "./channels/whatsapp-agent.js";
import {
  configPath,
  inspectConfig,
  loadConfig,
  type BotConfig,
  type FioConfig,
} from "./config.js";
import { harnessKey } from "./harness-switch.js";
import { doctor } from "./doctor.js";
import { readSecret } from "./secrets.js";
import {
  listenRestart,
  RestartBusy,
  SwitchBusy,
  type HarnessSwitchRequest,
} from "./restart.js";
import { Relay } from "./relay.js";
import { Store } from "./store.js";
import {
  telemetryHours,
  telemetryReport,
  telemetrySnapshot,
} from "./telemetry.js";

const USAGE = `Usage:
  fio setup [--config fio.yaml]              Configure harnesses, bots, and search & extract.
  fio login <profile> [--config fio.yaml]    Sign in by tag or add an installed harness account.
  fio run [--config fio.yaml]                Run enabled bots.
  fio chat --bot <name> [--config fio.yaml]  Talk to one bot in this terminal.
  fio telemetry --bot <name> [--hours N]     Usage and health (also --days 30|90, --json).
  fio doctor [--config fio.yaml] [--json]    Diagnose local state and connectivity.
  fio check-whatsapp --bot <name>            Check a WhatsApp Agent API key.

Scripted setup: fio setup agent | mcp | harness; fio setup web (see README).
Config: --config, then FIO_CONFIG, then ./fio.yaml.
Data dir: FIO_DATA_DIR, default ./data next to the config.`;

function stamp(): Logger {
  const at = () => new Date().toISOString();
  return {
    info: (line) => console.log(`${at()} ${line}`),
    warn: (line) => console.warn(`${at()} WARN ${line}`),
    error: (line) => console.error(`${at()} ERROR ${line}`),
  };
}

function flag(argv: string[], name: string) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function token(bot: BotConfig, config: FioConfig) {
  if (!bot.channel || bot.channel.type === "console") return "";
  return (
    (
      readSecret(config.dataDir, bot.channel.tokenEnv) ??
      process.env[bot.channel.tokenEnv]
    )?.trim() ?? ""
  );
}

type RunnableBot = { bot: BotConfig; credential: string };

function availableBots(
  config: ReturnType<typeof inspectConfig>,
  requireToken: boolean,
) {
  const log = stamp();
  // Keep the entire list for agentEnv's channel-token denylist.
  return config.bots.flatMap((bot, index): RunnableBot[] => {
    const errors = config.errors[index];
    if (errors.length) log.error(`[${bot.name}] skipped: ${errors.join(", ")}`);
    if (!bot.enabled || errors.length) return [];
    let credential = "";
    if (requireToken && bot.channel && bot.channel.type !== "console") {
      try {
        credential = token(bot, config);
      } catch {
        log.error(
          `[${bot.name}] skipped: cannot read ${bot.channel.tokenEnv}. Check credential storage.`,
        );
        return [];
      }
      if (!credential) {
        log.error(`[${bot.name}] skipped: ${bot.channel.tokenEnv} is not set.`);
        return [];
      }
    }
    return [{ bot, credential }];
  });
}

function channelFor(
  bot: BotConfig,
  config: FioConfig,
  store: Store,
  log: Logger,
  credential: string,
): Channel {
  switch (bot.channel?.type) {
    case "telegram":
      return new TelegramChannel({
        botName: bot.name,
        token: credential,
        tokenEnv: bot.channel.tokenEnv,
        allowedUserIds: bot.channel.allowedUserIds,
        menu: bot.channel.menu,
        zipPolicy: bot.channel.zipPolicy,
        skillsEnabled: bot.skills?.enabled,
        transcribe: localTranscriber(process.env.FIO_TRANSCRIBE_COMMAND),
        store,
        log,
      });
    case "whatsapp_agent":
      return new WhatsAppAgentGateway({
        stateDir: join(config.dataDir, "bots", bot.name, "whatsapp-agent"),
        token: credential,
        config: bot.channel,
        log,
      });
    case "console":
      return new ConsoleChannel();
    case undefined:
      return new HeadlessChannel();
  }
}

function checkWorkspaceInstructions(bot: BotConfig, log: Logger) {
  if (
    !["AGENTS.md", "CLAUDE.md", "GEMINI.md"].some((name) =>
      existsSync(join(bot.agent.cwd, name)),
    )
  )
    log.warn(
      `No workspace instruction files (AGENTS.md, CLAUDE.md or GEMINI.md) in ${bot.agent.cwd}.`,
    );
}

function sameBot(a: BotConfig, b: BotConfig, ignoreHarness = false) {
  const left = ignoreHarness
    ? {
        ...a,
        agent: {
          ...b.agent,
          cwd: a.agent.cwd,
          idleExitMinutes: a.agent.idleExitMinutes,
        },
      }
    : a;
  return (
    isDeepStrictEqual(left, b) &&
    isDeepStrictEqual(a.reservedTokenEnvs, b.reservedTokenEnvs)
  );
}

export function run(
  config: FioConfig,
  bots: BotConfig[],
  file?: string,
  listen = listenRestart,
) {
  return runPrepared(
    config,
    bots.map((bot) => ({ bot, credential: file ? token(bot, config) : "" })),
    file,
    listen,
  );
}

async function runPrepared(
  config: FioConfig,
  bots: RunnableBot[],
  file?: string,
  listen = listenRestart,
) {
  if (!bots.length) throw new Error("No runnable bot.");
  const { startWeb } = await import("./web/server.js");
  const store = new Store(join(config.dataDir, "fio.sqlite"));
  let control: Awaited<ReturnType<typeof listenRestart>> | undefined;
  const readiness = new Map<
    string,
    GatewayReadiness & { gateway: "telegram" | "whatsapp_agent" }
  >();
  function publishReadiness() {
    if (!control) return;
    const path = join(config.dataDir, "readiness.json");
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const snapshot = {
        pid: process.pid,
        gateways: Object.fromEntries(readiness),
      };
      writeFileSync(temp, JSON.stringify(snapshot, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temp, path);
    } catch {
      stamp().warn(
        "Could not write readiness.json. Check data directory permissions.",
      );
      try {
        rmSync(temp, { force: true });
      } catch {
        // An unwritable volume must not interrupt gateway polling.
      }
    }
  }
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let restarting: Promise<void> | undefined;
  let switching: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  function shutdown(code: number) {
    stopping ??= (async () => {
      if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
      control?.close();
      await restarting?.catch(() => undefined);
      await switching?.catch(() => undefined);
      await stop();
      active.web?.close();
      store.close();
      process.exit(code);
    })();
    return stopping;
  }
  const parseOpts = (path: string) => ({
    baseDir: dirname(path),
    env: process.env,
    configFile: path,
  });
  function snapshot(
    path: string,
    current: FioConfig,
    raw?: string,
  ): { yamlDigest?: string; reservedPaths?: string[] } {
    try {
      const yaml = raw ?? readFileSync(path, "utf8");
      const parsed = inspectConfig(yaml, parseOpts(path));
      if (
        !parsed.errors.flat().length &&
        parsed.dataDir === current.dataDir &&
        isDeepStrictEqual(parsed.mcpPrivateHosts, current.mcpPrivateHosts) &&
        parsed.bots.length === current.bots.length &&
        parsed.bots.every((bot, i) => sameBot(bot, current.bots[i]!))
      )
        return {
          yamlDigest: hash("sha256", yaml),
          reservedPaths: parsed.reservedPaths,
        };
    } catch {
      // Disk does not match runtime config; targeted switches fail closed.
    }
    return {};
  }
  async function prepare(
    config: FioConfig,
    bots: RunnableBot[],
    meta: { yamlDigest?: string; reservedPaths?: string[] } = {},
  ) {
    const web = bots.length
      ? await startWeb(config.dataDir, process.env)
      : undefined;
    return { config, bots, web, ...meta };
  }
  const relays: Relay[] = [];
  async function stop() {
    await Promise.all(
      relays.splice(0).map((relay) => relay.stop().catch(() => undefined)),
    );
  }
  async function start({
    config,
    bots,
    web,
  }: Awaited<ReturnType<typeof prepare>>) {
    readiness.clear();
    for (const { bot, credential } of bots) {
      const log = prefixed(stamp(), `[${bot.name}]`);
      const gateway = bot.channel?.type;
      const report = (state: GatewayReadiness) => {
        if (!file || !gateway || gateway === "console") return;
        readiness.set(bot.name, { gateway, ...state });
        log.info(`${gateway} readiness: ${state.status} (${state.reason}).`);
        publishReadiness();
      };
      let relay: Relay | undefined;
      try {
        checkWorkspaceInstructions(bot, log);
        // Read once per bot start; an invalid configured soul fails closed.
        const soul = bot.soul ? loadSoul(config.dataDir, bot) : undefined;
        const channel = !file
          ? new ConsoleChannel(process.stdin, process.stdout, () => {
              // Ctrl-D: let running turns and deliveries finish, then exit.
              void relays[0]!.idle().then(() => shutdown(0));
            })
          : channelFor(bot, config, store, log, credential);
        relay = new Relay({
          bot,
          channel,
          store,
          log,
          onReadiness: report,
          allBots: config.bots,
          teamPeers: () => relays,
          mcpPrivateHosts: config.mcpPrivateHosts,
          soul,
          webSocket: web?.path,
          harness: file
            ? { configFile: file, restart: applyTargetedSwitch }
            : undefined,
        });
        await relay.start();
        relays.push(relay);
        log.info(`started (${channel.id} channel).`);
      } catch (error) {
        await relay?.stop().catch(() => undefined);
        report({
          status: "stopped",
          reason: "gateway startup failed",
          since: new Date().toISOString(),
        });
        log.error(
          error instanceof SchedulerBusy
            ? "Startup failed. Telegram scheduler is busy. Check whether another fio run is already active."
            : "Startup failed. Check the workspace, memory and channel configuration.",
        );
      }
    }
    publishReadiness();
  }
  let active: Awaited<ReturnType<typeof prepare>>;
  try {
    active = await prepare(config, bots, file ? snapshot(file, config) : {});
    await start(active);
    if (!relays.length) {
      active.web?.close();
      throw new Error("No bot started.");
    }
  } catch (error) {
    store.close();
    throw error;
  }
  // Targeted harness switch: swap only the affected bot's ACP child/session.
  async function applyTargetedSwitch(request: HarnessSwitchRequest) {
    if (!file || stopping) throw new Error("Shutting down.");
    if (restarting) throw new RestartBusy("Restart already running.");
    if (switching) throw new SwitchBusy("Harness switch already in progress.");
    let done!: () => void;
    switching = new Promise<void>((r) => {
      done = r;
    });
    try {
      const yaml = readFileSync(file, "utf8");
      if (hash("sha256", yaml) !== request.afterDigest)
        throw new Error("Configuration drifted after publish.");
      if (
        !active.yamlDigest ||
        !active.reservedPaths ||
        request.beforeDigest !== active.yamlDigest
      )
        throw new Error(
          "Runtime configuration does not match disk before switch.",
        );
      const next = inspectConfig(yaml, parseOpts(file));
      const index = active.config.bots.findIndex(
        (item) => item.name === request.bot,
      );
      const relay = relays.find((item) => item.botName === request.bot);
      if (index < 0 || !relay) throw new Error("Target bot is not running.");
      const activeBot = active.config.bots[index]!;
      const runningBot = relay.botConfig;
      const nextBot = next.bots[index];
      if (
        next.errors.flat().length ||
        next.dataDir !== active.config.dataDir ||
        !isDeepStrictEqual(
          next.mcpPrivateHosts,
          active.config.mcpPrivateHosts,
        ) ||
        !isDeepStrictEqual(next.reservedPaths, active.reservedPaths) ||
        next.bots.length !== active.config.bots.length ||
        !nextBot ||
        nextBot.name !== request.bot ||
        !nextBot.enabled ||
        next.bots.some(
          (bot, i) => i !== index && !sameBot(bot, active.config.bots[i]!),
        ) ||
        (runningBot !== activeBot && !sameBot(runningBot, activeBot)) ||
        !sameBot(runningBot, nextBot, true)
      )
        throw new Error("Unrelated configuration changes detected.");
      const nextKey = harnessKey(nextBot.agent, next.dataDir);
      if (nextKey === harnessKey(runningBot.agent, active.config.dataDir))
        throw new Error("Target harness unchanged.");
      const closing = relay.switchHarness(nextBot.agent, nextKey, request);
      activeBot.agent = nextBot.agent;
      active.yamlDigest = request.afterDigest;
      await closing;
    } finally {
      switching = undefined;
      done();
    }
  }
  // Explicit setup reload reloads every bot.
  async function applyRestart() {
    if (!file || stopping) throw new Error("Shutting down.");
    if (restarting || switching)
      throw new RestartBusy("Restart already running.");
    restarting = reload(file);
    try {
      await restarting;
    } finally {
      restarting = undefined;
    }
  }
  async function reload(path: string) {
    const yaml = readFileSync(path, "utf8");
    const next = inspectConfig(yaml, parseOpts(path));
    if (next.dataDir !== config.dataDir)
      throw new Error("Changed data directory.");
    const runnable = availableBots(next, true);
    const candidate = await prepare(next, runnable, snapshot(path, next, yaml));
    // Keep the old web listener and credentials until every replacement starts.
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Bots are still busy.")),
          45_000,
        );
      });
      while (!relays.every((relay) => relay.isIdle)) {
        await Promise.race([
          Promise.all(relays.map((relay) => relay.idle())),
          timeout,
        ]);
      }
      if (stopping || readFileSync(path, "utf8") !== yaml)
        throw new Error("Restart interrupted.");
    } catch (error) {
      candidate.web?.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    await stop();
    await start(candidate);
    if (relays.length !== runnable.length) {
      await stop();
      candidate.web?.close();
      await start(active);
      throw new Error("Could not start all bots.");
    }
    active.web?.close();
    active = candidate;
    if (!runnable.length) waitForSetup();
    else updateKeepAlive();
  }
  function updateKeepAlive() {
    const need =
      !stopping &&
      (!relays.length || relays.some((relay) => !relay.botConfig.channel));
    if (control) {
      if (need) control.ref();
      else control.unref();
      if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
      return;
    }
    if (need && !keepAlive) keepAlive = setInterval(() => {}, 60 * 60_000);
    else if (!need && keepAlive) {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
  }
  function waitForSetup() {
    if (control) {
      control.ref();
      stamp().info("No runnable bots. Waiting for setup to reload.");
    }
  }
  if (file) {
    try {
      control = await listen(
        file,
        config.dataDir,
        applyRestart,
        applyTargetedSwitch,
      );
      updateKeepAlive();
      publishReadiness();
    } catch {
      stamp().warn(
        "Setup restart unavailable. Check data directory permissions, path length and other running instances.",
      );
      updateKeepAlive();
    }
  }
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
}

function telemetry(args: string[]) {
  const string = { type: "string" } as const;
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      bot: string,
      hours: string,
      days: string,
      help: { type: "boolean" },
      json: { type: "boolean" },
      config: string,
    },
  });
  if (tokens.length !== Object.keys(values).length) throw new Error(USAGE);
  if (values.help) {
    console.log(`Usage: fio telemetry --bot <name> [--hours N | --days 30|90] [--json] [--config file]
Read local bot usage and health across all chats. Default 24 hours (1-168).`);
    return;
  }
  if (values.days !== undefined && values.hours !== undefined)
    throw new Error("Choose either --hours or --days");
  const hours = telemetryHours(
    values.days === undefined ? values.hours : `${values.days}d`,
  );
  if (!hours || (values.hours !== undefined && hours > 168))
    throw new Error("Use --hours 1 to 168 or --days 30 or 90");
  if (!values.bot) throw new Error("--bot is required");
  const file = configPath(
    values.config === undefined ? [] : ["--config", values.config],
    process.env,
    process.cwd(),
  );
  const config = loadConfig(file);
  const bot = config.bots.find((item) => item.name === values.bot);
  if (!bot) throw new Error("--bot must name a bot in the config");
  // Store startup migrates the database and recovers interrupted deliveries.
  const db = new DatabaseSync(join(config.dataDir, "fio.sqlite"), {
    readOnly: true,
  });
  try {
    const params = [db, bot.name, null, hours, Date.now()] as const;
    console.log(
      values.json
        ? JSON.stringify(telemetrySnapshot(...params))
        : telemetryReport(...params),
    );
  } finally {
    db.close();
  }
}

function loginConfig(file: string): ReturnType<typeof inspectConfig> {
  const baseDir = dirname(file);
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    // Setup can save profiles before the first bot creates the config.
    if (!stat)
      return {
        configFile: file,
        dataDir: resolve(baseDir, process.env.FIO_DATA_DIR ?? "data"),
        bots: [],
        errors: [],
        reservedPaths: [],
        mcpPrivateHosts: [],
      };
    if (stat.isFile())
      return inspectConfig(readFileSync(file, "utf8"), {
        baseDir,
        configFile: file,
        env: process.env,
        editing: true,
      });
  } catch {
    // Config diagnostics may include private data.
  }
  throw new Error("Cannot read login configuration. Check the config file.");
}

export async function main(argv: string[]) {
  const [command, ...rest] = argv;
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  ) {
    console.log(USAGE);
    return;
  }
  if (command === "skill-drafts")
    return (await import("./skills/draft-cli.js")).skillDrafts(rest);
  if (command === "research")
    return (await import("./web/research.js")).research(rest);
  if (command === "telemetry") return telemetry(rest);
  if (command === "dream")
    return (await import("./memory/dream.js")).dream(rest);
  if (command === "browser")
    return (await import("./browser/cli.js")).browser(rest);
  if (command === "doctor") return doctor(rest);
  if (command === "workflows")
    return (await import("./workflows/cli.js")).workflows(rest);
  if (command === "login") {
    const [name, option, path] = rest;
    if (!name?.trim() || name.startsWith("-")) throw new Error(USAGE);
    if (
      rest.length !== 1 &&
      (rest.length !== 3 ||
        option !== "--config" ||
        !path.trim() ||
        path.startsWith("-"))
    )
      throw new Error(USAGE);
    const file = configPath(rest, process.env, process.cwd());
    return (await import("./profiles.js")).loginCommand(
      loginConfig(file),
      name,
    );
  }
  if (command === "backup") return backup(rest);
  let configArgs = rest;
  if (command === "run") {
    const { values, tokens } = parseArgs({
      args: rest,
      tokens: true,
      options: { config: { type: "string" } },
    });
    if (tokens.length !== Object.keys(values).length) throw new Error(USAGE);
    configArgs = values.config === undefined ? [] : ["--config", values.config];
  }
  const file = configPath(configArgs, process.env, process.cwd());
  if (command === "crm") return crmCLI(rest);
  if (command === "setup") {
    if (rest[0] === "web")
      return (await import("./web/setup.js")).setupWeb(file, rest.slice(1));
    if (rest[0] === "harness")
      return (await import("./harness-switch.js")).harnessCli(
        file,
        rest.slice(1),
      );
    if (rest[0] === "mcp" || rest[0] === "agent")
      return (await import("./manage.js")).manage(file, rest[0], rest.slice(1));
    if (rest.length && !(rest.length === 2 && rest[0] === "--config"))
      throw new Error(USAGE);
    return (await import("./setup.js")).setup(file);
  }
  if (command === "office")
    return (await import("./office/cli.js")).office(rest);
  if (command !== "run" && command !== "chat" && command !== "check-whatsapp")
    throw new Error(`unknown command "${command}"\n\n${USAGE}`);
  const config = inspectConfig(readFileSync(file, "utf8"), {
    env: process.env,
    baseDir: dirname(file),
    configFile: file,
  });
  const available = availableBots(config, command === "run");
  if (command === "run") return runPrepared(config, available, file);
  const name = flag(rest, "--bot");
  const bot = available.find(({ bot }) => bot.name === name)?.bot;
  if (!bot)
    throw new Error(
      `--bot must name a bot in the config (${available.map(({ bot }) => bot.name).join(", ")})`,
    );
  if (command === "chat") return run(config, [bot]);
  if (bot.channel?.type !== "whatsapp_agent")
    throw new Error(`${bot.name} is not a whatsapp_agent bot`);
  const key = token(bot, config);
  if (!key) throw new Error(`${bot.channel.tokenEnv} is not set`);
  const check = await checkAgentKey(key);
  console.log(`${check.result}${check.detail ? `: ${check.detail}` : ""}`);
  process.exitCode = check.result === "ok" ? 0 : 1;
}

function invokedDirectly() {
  try {
    return (
      import.meta.url ===
      pathToFileURL(realpathSync(process.argv[1] ?? "")).href
    );
  } catch {
    return false;
  }
}

if (invokedDirectly())
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
