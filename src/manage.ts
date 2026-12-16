import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { isSeq, visit, type Document } from "yaml";
import { AcpAgent } from "./agents/acp.js";
import { checkMcpServers, describeMcpHealth } from "./agents/mcp-health.js";
import {
  ChoiceError,
  fields,
  selector,
  SessionSetupError,
  type Choices,
} from "./agents/options.js";
import {
  ENV_NAME,
  MCP_NAME,
  parseConfig,
  parseConfigDocument,
  agentEnv,
  type BotConfig,
} from "./config.js";
import { isPiPreset, PRESETS, quote, warnPiHttpMcp } from "./harnesses.js";
import { selectedProfile } from "./profiles.js";

function argumentsFor(area: string, args: string[]) {
  const string = { type: "string" } as const;
  const many = { type: "string", multiple: true } as const;
  try {
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        list: { type: "boolean" },
        check: { type: "boolean" },
        config: string,
        bot: string,
        model: string,
        effort: string,
        add: string,
        command: string,
        url: string,
        env: many,
        "bearer-env": string,
        "header-env": many,
      },
    });
    const seen = new Set<string>();
    for (const token of tokens)
      if (token.kind === "option") {
        if (
          !["config", "bot", "list"].includes(token.name) &&
          (area === "agent") !== ["model", "effort"].includes(token.name)
        )
          throw new Error();
        if (
          (!["list", "check"].includes(token.name) && !token.value) ||
          (seen.has(token.name) && !["env", "header-env"].includes(token.name))
        )
          throw new Error();
        seen.add(token.name);
      }
    return values;
  } catch {
    throw new Error(
      `Invalid setup ${area} arguments. See fio --help. Use environment variable names only.`,
    );
  }
}

// Never invoke a package installer for discovery or as a new MCP command.
export function checkCommand(command: string) {
  if (
    /^(npx|npm|pnpm|yarn|bunx?|uvx?|pipx|deno)(\.cmd|\.exe)?$/i.test(
      basename(command),
    )
  )
    throw new Error(
      "MCP and agent setup require an installed executable. Package runners are disabled.",
    );
}

function references(pairs: string[] = [], stdio = false) {
  const result: Record<string, string> = {};
  for (const pair of pairs) {
    const [key, ref, ...extra] = pair.split("=");
    if (
      !key ||
      !ref ||
      extra.length ||
      !ENV_NAME.test(ref) ||
      (stdio ? !ENV_NAME.test(key) : !/^[a-z][\w-]*$/i.test(key)) ||
      Object.hasOwn(result, key)
    )
      throw new Error("Expected unique MCP NAME=ENV_VAR references.");
    result[key] = stdio ? "${" + ref + "}" : ref;
  }
  return result;
}

function server(args: ReturnType<typeof argumentsFor>) {
  const name = args.add;
  if (!name || !MCP_NAME.test(name))
    throw new Error("Specify a short MCP server name with --add.");
  if (args.command && !args.url && !args["bearer-env"] && !args["header-env"]) {
    if (!/^(?:\/[\w./+-]+|[\w][\w.+-]*)$/.test(args.command))
      throw new Error("Use one installed MCP executable, without arguments.");
    checkCommand(args.command);
    return { name, command: args.command, env: references(args.env, true) };
  }
  if (args.url && !args.command && !args.env) {
    return {
      name,
      type: "http",
      url: args.url,
      bearer_env: args["bearer-env"],
      headers_env: references(args["header-env"]),
    };
  }
  throw new Error(
    "Choose one MCP transport with --command or --url and its matching options.",
  );
}

export function publish(
  file: string,
  original: string,
  next: string,
  commit: (replace: () => void) => void = (replace) => replace(),
  announce = true,
) {
  const lock = file + ".lock";
  const backup = file + ".bak-" + randomUUID();
  const temp = lock + "/candidate";
  mkdirSync(lock, { mode: 0o700 });
  try {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      readFileSync(file, "utf8") !== original
    )
      throw new Error("Config changed or is linked. Check it and retry.");
    const options = { flag: "wx", mode: 0o600, flush: true };
    writeFileSync(temp, next, options);
    writeFileSync(backup, original, options);
    commit(() => renameSync(temp, file));
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    rmdirSync(lock);
  }
  if (announce)
    console.log(`Saved. Backup at ${backup}. Restart Fio to apply.`);
  return backup;
}

export class AgentAuthError extends Error {}

export function authGuidance(
  bot: BotConfig,
  bots: BotConfig[],
  dataDir?: string,
) {
  const profile = selectedProfile(bot, bots, dataDir);
  if (!profile)
    return "Authentication required. Sign in to the configured agent account and retry.";
  const { preset, name } = profile;
  const label = PRESETS[preset].label;
  if (name) {
    const login = name.includes(" ") ? quote(name) : name;
    return (
      `Authentication required for ${label} profile ${name}. Run fio login ${login}` +
      (isPiPreset(preset)
        ? ", then use /login in Pi and select a provider."
        : ".")
    );
  }
  return (
    `Authentication required for the ${label} default account. This is not a named profile. Choose a named profile in Harness or sign in to the default account` +
    (isPiPreset(preset) ? " using /login in Pi." : ".")
  );
}

export async function inspectAgent(
  bot: BotConfig,
  bots: BotConfig[],
  choices: Choices,
  select?: (agent: AcpAgent, sessionId: string) => Promise<string | undefined>,
  dataDir?: string,
  signal?: AbortSignal,
) {
  checkCommand(bot.agent.command);
  const quiet = () => {};
  let agent: AcpAgent | undefined;
  let phase = "initialize";
  try {
    if (select) console.log("ACP initialize… Ctrl+C to cancel.");
    agent = await AcpAgent.start({
      signal,
      command: bot.agent.command,
      args: bot.agent.args,
      cwd: bot.agent.cwd,
      env: agentEnv(bot, bots),
      choices,
      startTimeoutMs: 30_000,
      sessionTimeoutMs: 30_000,
      log: { info: quiet, warn: quiet, error: quiet },
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    });
    phase = "session/new";
    if (select) console.log("ACP session/new…");
    const { sessionId, configOptions } = await agent.newSession(
      bot.agent.cwd,
      [],
    );
    if (select) {
      phase = "option validation";
      try {
        return await select(agent, sessionId);
      } finally {
        if (!signal?.aborted) console.log("Closing ACP…");
        await agent.closeSession(sessionId);
      }
    }
    await agent.closeSession(sessionId);
    for (const field of fields) {
      const option = selector(configOptions, field);
      console.log(
        field,
        option
          ? `current ${JSON.stringify(option.current)}, choices ${JSON.stringify(option.values)}`
          : "not advertised as a supported selector",
      );
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SessionSetupError && !select) throw error;
    // AcpAgent.start wraps initialize failures. Never display agent diagnostics.
    const request =
      !agent && error instanceof Error ? (error.cause ?? error) : error;
    if (request instanceof RequestError && request.code === -32000)
      throw new AgentAuthError(authGuidance(bot, bots, dataDir));
    if (select) console.log("ACP failed during " + phase + ".");
    if (error instanceof ChoiceError) throw error;
    throw new Error(
      "Cannot inspect ACP options. Check the installed agent, working directory and login.",
    );
  } finally {
    await agent?.close();
  }
}

export function rejectAliases(doc: Document) {
  visit(doc, {
    Alias() {
      throw new Error(
        "Expand YAML aliases before using setup to edit this config.",
      );
    },
  });
}

export async function manage(file: string, area: string, argv: string[]) {
  const args = argumentsFor(area, argv);
  if (args.config) file = resolve(args.config);
  if (!lstatSync(file).isFile()) throw new Error("Use a regular config file.");
  const original = readFileSync(file, "utf8");
  const options = { env: process.env, baseDir: dirname(file) };
  const config = parseConfig(original, options);
  const index = config.bots.findIndex((bot) => bot.name === args.bot);
  const bot = config.bots[index];
  if (!bot) throw new Error("--bot must name an existing bot.");
  const doc = parseConfigDocument(original);
  const only = (flag: string) =>
    Object.keys(args).every(
      (key) => key === "config" || key === "bot" || key === flag,
    );
  const listing = only("list");
  if (args.list && !listing)
    throw new Error("Use --list alone with --bot and optional --config.");
  if (args.check) {
    if (area !== "mcp" || !only("check"))
      throw new Error("Use --check alone with --bot and optional --config.");
    warnPiHttpMcp(
      bot.agent.command,
      bot.mcpServers.some((server) => server.type === "http"),
    );
    if (!bot.mcpServers.length) console.log("No extra MCP servers.");
    // A real handshake (initialize, tools/list) per server. Never tools/call.
    const checked = await checkMcpServers(bot.mcpServers, {
      botName: bot.name,
      env: process.env,
      dataDir: config.dataDir,
      cwd: bot.agent.cwd,
      oauth: { privateHosts: config.mcpPrivateHosts },
    });
    for (const { name, health } of checked)
      console.log(JSON.stringify(name), describeMcpHealth(health));
    return;
  }
  if (!listing) rejectAliases(doc);
  if (area === "agent") {
    const choices = listing
      ? {}
      : {
          model: args.model ?? bot.agent.model,
          effort: args.effort ?? bot.agent.effort,
        };
    await inspectAgent(bot, config.bots, choices, undefined, config.dataDir);
    if (listing) return;
    const selected = args;
    for (const field of fields)
      if (selected[field] !== undefined)
        doc.setIn(["bots", index, "agent", field], selected[field]);
  } else if (listing) {
    warnPiHttpMcp(
      bot.agent.command,
      bot.mcpServers.some((server) => server.type === "http"),
    );
    if (!bot.mcpServers.length) console.log("No extra MCP servers.");
    for (const item of bot.mcpServers)
      console.log(JSON.stringify(item.name), item.type ?? "stdio");
    return;
  }
  if (area === "mcp") {
    const path = ["bots", index, "mcp_servers"];
    const entry = server(args);
    if (doc.getIn(path) == null) doc.setIn(path, doc.createNode([entry]));
    else {
      const current = doc.getIn(path);
      if (!isSeq(current)) throw new Error("Expected an MCP server list.");
      current.flow = false;
      current.add(doc.createNode(entry));
    }
  }
  const next = doc.toString();
  const updated = parseConfig(next, options).bots[index];
  if (area === "mcp")
    warnPiHttpMcp(
      updated.agent.command,
      updated.mcpServers.some((server) => server.type === "http"),
    );
  publish(file, original, next);
}
