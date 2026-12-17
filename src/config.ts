import { hash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isolateProfileEnv } from "./profiles.js";
import { verifiedExecutorOauth, verifiedCustomOauth } from "./mcp-oauth.js";
import {
  allowsHeader,
  customBearer,
  readSecret,
  secretKind,
} from "./secrets.js";
import { isScalar, parseDocument } from "yaml";
import { webVariables } from "./web/config.js";
import { ATTACHMENT_URL_DEFAULTS } from "./channels/channel.js";
import {
  WHATSAPP_AGENT_DEFAULTS,
  type WhatsAppAgentConfig,
} from "./channels/whatsapp-agent.js";

/**
 * `fio.yaml`. Secrets are never literal: a channel names the environment
 * variable that holds its token (`token_env`), and agent or MCP `env` values
 * that look like secrets must be `${VAR}` references.
 */

export interface TelegramChannelConfig {
  type: "telegram";
  tokenEnv: string;
  /** Empty refuses everyone and logs the sender id. */
  allowedUserIds: number[];
}

export type WhatsAppChannelConfig = {
  type: "whatsapp_agent";
} & WhatsAppAgentConfig;

export interface ConsoleChannelConfig {
  type: "console";
  /** Only present on invalid rows, to keep their keys out of healthy agents. */
  tokenEnv?: string;
}

export type ChannelConfig =
  TelegramChannelConfig | WhatsAppChannelConfig | ConsoleChannelConfig;

export type McpServerConfig =
  | McpStdioConfig
  | McpExecutorConfig
  | {
      name: string;
      type: "http";
      url: string;
      bearerEnv?: string;
      headersEnv: Record<string, string>;
    };

interface McpStdioConfig {
  type?: "stdio";
  name: string;
  command: string;
  args: string[];
  /** Values may hold `${VAR}` references, resolved when the session starts. */
  env: Record<string, string>;
}

export interface McpExecutorConfig {
  name: string;
  type: "executor";
  /** The named sign-in profile this server uses. Never optional. */
  connection: string;
  /** Opaque id of the verified login profile; absent until one succeeds. */
  profile?: string;
  /** The CLI executable: "executor" on PATH or a private install path. */
  command: string;
  /** `<dataDir>/executor-cli/profiles/<bot>/<connection>/<profile|_unsigned>`, derived at parse time. */
  profileDir: string;
}

export interface AgentConfig {
  model?: string;
  effort?: string;
  command: string;
  args: string[];
  /** Added to the agent's environment. `${VAR}` references are resolved. */
  env: Record<string, string>;
  /** The bot's working directory: holds its persona (AGENTS.md / CLAUDE.md). */
  cwd: string;
  idleExitMinutes: number;
}

export interface A2aPeerConfig {
  name: string;
  cardUrl: string;
  endpoint: string;
  tokenEnv: string;
  allowPrivate?: boolean;
}

export interface A2aConfig {
  peers: Record<string, A2aPeerConfig>;
  privateHosts?: string[];
  serve?: A2aServeConfig;
}

export interface A2aServeConfig {
  bot: string;
  bind: { host: string; port: number };
  publicUrl: string;
  skillDescription: string;
  allow: { name: string; tokenEnv: string }[];
}

export interface BotConfig {
  enabled: boolean;
  name: string;
  /** IANA zone for the prompt header and daily notes. Default: the process zone. */
  timezone?: string;
  channel?: ChannelConfig;
  /** Keep rejected token names out of other agents even when the channel uses a fallback. */
  invalidTokenEnv?: string;
  /** Config-wide reservations for agent and MCP environment filtering. */
  readonly reservedTokenEnvs?: readonly string[];
  agent: AgentConfig;
  mcpServers: McpServerConfig[];
  /** Configured A2A peer names this bot is allowed to call on authorized human chats. */
  a2aPeers: string[];
  memoryDir: string;
  session: {
    idleRotateHours: number;
    maxTurns: number;
    /** Only used when the agent reports context usage. 0 turns it off. */
    maxContextTokens: number;
  };
  approvals: { timeoutMinutes: number };
  /** Send a short line per tool call. Off by default (WhatsApp budgets are small). */
  progressMessages: boolean;
  /** Operator persona name: `<dataDir>/souls/<name>.md`, read once at start. */
  soul?: string;
}

export interface FioConfig {
  dataDir: string;
  bots: BotConfig[];
  mcpPrivateHosts: string[];
  a2a: A2aConfig;
}

export function botDefaults(name: string, dataDir: string): BotConfig {
  return {
    name,
    enabled: true,
    channel: { type: "console" },
    agent: {
      command: "",
      args: [],
      env: {},
      cwd: join(dataDir, "bots", name, "workspace"),
      idleExitMinutes: 15,
    },
    mcpServers: [],
    a2aPeers: [],
    memoryDir: join(dataDir, "bots", name, "memory"),
    session: { idleRotateHours: 6, maxTurns: 40, maxContextTokens: 100_000 },
    approvals: { timeoutMinutes: 10 },
    progressMessages: false,
  };
}

export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
// Existing ${VAR} references can name variables longer than token_env allows.
export const ENV_REF_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ENV_REF = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
const BOT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
/** A file name under the fixed operator root, never a path. */
export const SOUL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const AGENT_USER_ID = /^user:\S+$/;

type Problems = string[] & { preserveUnknown?: boolean };
type Map = Record<string, unknown>;

function isMap(value: unknown): value is Map {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkKeys(
  value: Map,
  path: string,
  allowed: readonly string[],
  problems: Problems,
) {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    if (problems.preserveUnknown && !SECRET_NAME.test(key)) continue;
    problems.push(
      `${path}.${key}: unknown key${SECRET_NAME.test(key) ? " (secrets are never read from the config; name an environment variable with token_env, or use ${VAR} in env)" : ""}`,
    );
  }
}

function str(
  value: unknown,
  path: string,
  problems: Problems,
  fallback?: string,
): string {
  if (value === undefined || value === null) {
    if (fallback === undefined) problems.push(`${path} is required`);
    return fallback ?? "";
  }
  if (typeof value === "string" && value.trim()) return value.trim();
  problems.push(`${path} must be a non-empty string`);
  return fallback ?? "";
}

function num(
  value: unknown,
  path: string,
  problems: Problems,
  fallback: number,
  check: (n: number) => boolean,
  rule: string,
) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && check(value))
    return value;
  problems.push(`${path} must be ${rule}`);
  return fallback;
}

function bool(
  value: unknown,
  path: string,
  problems: Problems,
  fallback: boolean,
) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  problems.push(`${path} must be true or false`);
  return fallback;
}

function strings(value: unknown, path: string, problems: Problems) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return value as string[];
  problems.push(`${path} must be a list of strings`);
  return [];
}

function envMap(value: unknown, path: string, problems: Problems) {
  if (value === undefined || value === null) return {};
  if (!isMap(value)) {
    problems.push(`${path} must be a map of NAME: value`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) {
      problems.push(`${path}.${name} is not an environment variable name`);
      continue;
    }
    if (
      typeof raw !== "string" &&
      typeof raw !== "number" &&
      typeof raw !== "boolean"
    ) {
      problems.push(`${path}.${name} must be a string`);
      continue;
    }
    const text = String(raw);
    if (SECRET_NAME.test(name) && !/^\$\{[A-Z_][A-Z0-9_]*\}$/.test(text)) {
      problems.push(
        `${path}.${name} looks like a secret: reference an environment variable as \${${name}} instead of a literal value`,
      );
      continue;
    }
    out[name] = text;
  }
  return out;
}

function tokenEnv(
  value: unknown,
  path: string,
  problems: Problems,
  fallback: string,
) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string" && ENV_NAME.test(value.trim()))
    return value.trim();
  problems.push(`${path} must be an environment variable name`);
  return fallback;
}

export const CHANNEL_KEYS = {
  telegram: ["type", "token_env", "allowed_user_ids"],
  whatsapp_agent: [
    "type",
    "token_env",
    "allowed_users",
    "read_receipts",
    "retry_ambiguous_sends",
    "send_retries",
    "max_media_mb",
    "attachment_urls",
  ],
};
export const ATTACHMENT_URL_KEYS = ["hosts", "timeout_seconds", "max_mb"];

function channelConfig(
  value: unknown,
  path: string,
  problems: Problems,
): ChannelConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isMap(value)) {
    problems.push(`${path} must be a map with a type`);
    return { type: "console" };
  }
  const type = value.type;
  if (type === "telegram") {
    checkKeys(value, path, CHANNEL_KEYS[type], problems);
    const ids = value.allowed_user_ids ?? [];
    let allowedUserIds: number[] = [];
    if (
      Array.isArray(ids) &&
      ids.every((id) => Number.isSafeInteger(id) && id > 0)
    )
      allowedUserIds = ids as number[];
    else
      problems.push(
        `${path}.allowed_user_ids must be numeric Telegram user ids`,
      );
    return {
      type,
      tokenEnv: tokenEnv(
        value.token_env,
        `${path}.token_env`,
        problems,
        "TELEGRAM_BOT_TOKEN",
      ),
      allowedUserIds,
    };
  }
  if (type === "whatsapp_agent") {
    checkKeys(value, path, CHANNEL_KEYS[type], problems);
    const users = strings(
      value.allowed_users,
      `${path}.allowed_users`,
      problems,
    ).map((id) => id.trim());
    if (!users.every((id) => AGENT_USER_ID.test(id)))
      problems.push(`${path}.allowed_users takes user:<id> entries`);
    const mb = num(
      value.max_media_mb,
      `${path}.max_media_mb`,
      problems,
      WHATSAPP_AGENT_DEFAULTS.maxMediaBytes / 1024 / 1024,
      (n) => n > 0 && n <= 16,
      "above 0 and at most 16",
    );
    const urls = value.attachment_urls;
    let attachmentUrls = ATTACHMENT_URL_DEFAULTS;
    if (urls !== undefined && urls !== null) {
      if (!isMap(urls)) problems.push(`${path}.attachment_urls must be a map`);
      else {
        checkKeys(
          urls,
          `${path}.attachment_urls`,
          ATTACHMENT_URL_KEYS,
          problems,
        );
        attachmentUrls = {
          hosts: strings(
            urls.hosts,
            `${path}.attachment_urls.hosts`,
            problems,
          ).map((host) => host.toLowerCase()),
          timeoutMs:
            num(
              urls.timeout_seconds,
              `${path}.attachment_urls.timeout_seconds`,
              problems,
              20,
              (n) => n > 0,
              "a positive number",
            ) * 1000,
          maxBytes: Math.floor(
            num(
              urls.max_mb,
              `${path}.attachment_urls.max_mb`,
              problems,
              16,
              (n) => n > 0 && n <= 16,
              "above 0 and at most 16",
            ) *
              1024 *
              1024,
          ),
        };
      }
    }
    return {
      type,
      tokenEnv: tokenEnv(
        value.token_env,
        `${path}.token_env`,
        problems,
        WHATSAPP_AGENT_DEFAULTS.tokenEnv,
      ),
      allowedUsers: users.filter((id) => AGENT_USER_ID.test(id)),
      readReceipts: bool(
        value.read_receipts,
        `${path}.read_receipts`,
        problems,
        true,
      ),
      retryAmbiguousSends: bool(
        value.retry_ambiguous_sends,
        `${path}.retry_ambiguous_sends`,
        problems,
        false,
      ),
      sendRetries: num(
        value.send_retries,
        `${path}.send_retries`,
        problems,
        WHATSAPP_AGENT_DEFAULTS.sendRetries,
        (n) => Number.isInteger(n) && n >= 0 && n <= 10,
        "0 to 10",
      ),
      maxMediaBytes: Math.floor(mb * 1024 * 1024),
      attachmentUrls,
    };
  }
  if (type === "console") checkKeys(value, path, ["type"], problems);
  else
    problems.push(
      `${path}.type must be one of telegram, whatsapp_agent, console`,
    );
  if (
    typeof value.token_env === "string" &&
    ENV_NAME.test(value.token_env.trim())
  )
    return { type: "console", tokenEnv: value.token_env.trim() };
  return { type: "console" };
}

export const MCP_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const RESERVED_MCP_NAMES = [
  "fio-memory",
  "fio-schedule",
  "fio-web",
  "fio-files",
  "fio-a2a",
];

export function validMcpUrl(url: string) {
  return (
    URL.canParse(url) &&
    !/\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w-]{8,}/i.test(url) &&
    /^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._~/-]*)?$/i.test(url)
  );
}

export function validA2aUrl(url: string, allowPrivate = false) {
  if (
    !URL.canParse(url) ||
    /\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w-]{8,}/i.test(url)
  )
    return false;
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    return false;
  if (
    parsed.protocol === "https:" &&
    !parsed.port &&
    /^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~/-]*)?$/i.test(url)
  )
    return true;
  if (
    allowPrivate &&
    parsed.protocol === "http:" &&
    parsed.hostname === "127.0.0.1" &&
    /^\d+$/.test(parsed.port) &&
    Number(parsed.port) >= 1 &&
    Number(parsed.port) <= 65535 &&
    /^http:\/\/127\.0\.0\.1:\d+(?:\/[a-z0-9._~/-]*)?$/i.test(url)
  )
    return true;
  return false;
}

function parseA2aPrivateHosts(value: unknown, problems: Problems): string[] {
  if (value === undefined || value === null) return [];
  let rawList: string[];
  if (typeof value === "string") {
    if (!value.trim()) return [];
    rawList = value.split(",").map((h) => h.trim().toLowerCase());
  } else if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string")
  ) {
    rawList = value.map((h) => h.trim().toLowerCase());
  } else {
    problems.push(
      "a2a.private_hosts must be a list of DNS hostnames or a comma-separated string",
    );
    return [];
  }
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (
    rawList.some(
      (host) =>
        !host ||
        host.length > 253 ||
        !host.includes(".") ||
        /(^|\.)localhost$/.test(host) ||
        !host.split(".").every((part) => label.test(part)) ||
        !URL.canParse("https://" + host) ||
        isIP(new URL("https://" + host).hostname),
    )
  ) {
    problems.push(
      "a2a.private_hosts must list exact DNS hostnames with a dot (no wildcards, IPs, ports, schemes or paths)",
    );
    return [];
  }
  return [...new Set(rawList)];
}

function a2aServeConfig(
  value: unknown,
  problems: Problems,
): A2aServeConfig | undefined {
  if (value === undefined) return;
  const at = "a2a.serve";
  if (!isMap(value)) {
    problems.push(`${at} must be a map`);
    return;
  }
  checkKeys(
    value,
    at,
    ["bot", "bind", "public_url", "skill_description", "allow"],
    problems,
  );
  const bot = str(value.bot, `${at}.bot`, problems);
  const publicUrl = str(value.public_url, `${at}.public_url`, problems);
  try {
    const url = new URL(publicUrl);
    if (
      !/^https?:\/\//i.test(publicUrl) ||
      url.username ||
      url.password ||
      /[?#]/.test(publicUrl)
    )
      throw new Error();
  } catch {
    problems.push(
      `${at}.public_url must be an HTTP(S) endpoint URL without credentials, query or fragment`,
    );
  }
  const skillDescription = str(
    value.skill_description,
    `${at}.skill_description`,
    problems,
  );
  const address = str(value.bind, `${at}.bind`, problems, "127.0.0.1:9900");
  const match = /^(?:\[([\da-f:.]+)\]|([a-z\d.-]+)):(\d+)$/i.exec(address);
  const port = Number(match?.[3]);
  if (!match || port < 1 || port > 65535 || (match[1] && isIP(match[1]) !== 6))
    problems.push(`${at}.bind must be host:port or [IPv6]:port`);
  const bind = { host: match?.[1] ?? match?.[2] ?? "", port };
  const allow: A2aServeConfig["allow"] = [];
  const names = new Set<string>();
  const refs = new Set<string>();
  if (!isMap(value.allow) || !Object.keys(value.allow).length)
    problems.push(`${at}.allow must be a non-empty map of peers`);
  else
    for (const [name, entry] of Object.entries(value.allow)) {
      const path = `${at}.allow.${name}`;
      if (!MCP_NAME.test(name) || names.has(name.toLowerCase())) {
        problems.push(`${path}: invalid or duplicate peer name`);
        continue;
      }
      names.add(name.toLowerCase());
      if (!isMap(entry)) {
        problems.push(`${path} must be a map`);
        continue;
      }
      checkKeys(entry, path, ["token_env"], problems);
      const tokenEnv =
        typeof entry.token_env === "string" ? entry.token_env.trim() : "";
      if (!ENV_NAME.test(tokenEnv))
        problems.push(`${path}.token_env must be an environment variable name`);
      else if (refs.has(tokenEnv))
        problems.push(`${path}.token_env must be unique among inbound peers`);
      else {
        refs.add(tokenEnv);
        allow.push({ name, tokenEnv });
      }
    }
  return { bot, bind, publicUrl, skillDescription, allow };
}

function a2aConfig(value: unknown, problems: Problems): A2aConfig {
  if (value === undefined || value === null)
    return { peers: {}, privateHosts: [] };
  if (!isMap(value)) {
    problems.push("a2a must be a map");
    return { peers: {}, privateHosts: [] };
  }
  checkKeys(value, "a2a", ["peers", "private_hosts", "serve"], problems);
  const privateHosts = parseA2aPrivateHosts(value.private_hosts, problems);
  const serve = a2aServeConfig(value.serve, problems);
  const config: A2aConfig = {
    peers: {},
    privateHosts,
    ...(serve ? { serve } : {}),
  };
  const rawPeers = value.peers;
  if (rawPeers === undefined || rawPeers === null) return config;
  if (!isMap(rawPeers)) {
    problems.push("a2a.peers must be a map of peer names to peer settings");
    return config;
  }
  const { peers } = config;
  const seen = new Set<string>();
  for (const [name, entry] of Object.entries(rawPeers)) {
    const at = `a2a.peers.${name}`;
    if (!MCP_NAME.test(name)) {
      problems.push(
        `${at}: peer name must start with a letter or digit, up to 64 letters, digits, dots, underscores or hyphens`,
      );
      continue;
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      problems.push(`${at}: duplicate peer name`);
      continue;
    }
    seen.add(lower);
    if (!isMap(entry)) {
      problems.push(`${at} must be a map`);
      continue;
    }
    checkKeys(
      entry,
      at,
      ["card_url", "endpoint", "token_env", "allow_private"],
      problems,
    );
    let allowPrivate = false;
    if (entry.allow_private !== undefined) {
      if (typeof entry.allow_private === "boolean")
        allowPrivate = entry.allow_private;
      else problems.push(`${at}.allow_private must be a boolean`);
    }
    const cardUrl = str(entry.card_url, `${at}.card_url`, problems);
    if (cardUrl && !validA2aUrl(cardUrl, allowPrivate))
      problems.push(
        allowPrivate
          ? `${at}.card_url requires an HTTPS URL on port 443 or http://127.0.0.1:<port> without user info, query or fragment`
          : `${at}.card_url requires a public HTTPS URL on port 443 without user info, query or fragment`,
      );
    const endpoint = str(entry.endpoint, `${at}.endpoint`, problems);
    if (endpoint && !validA2aUrl(endpoint, allowPrivate))
      problems.push(
        allowPrivate
          ? `${at}.endpoint requires an HTTPS URL on port 443 or http://127.0.0.1:<port> without user info, query or fragment`
          : `${at}.endpoint requires a public HTTPS URL on port 443 without user info, query or fragment`,
      );
    const rawToken = entry.token_env;
    let tokenEnvName = "";
    if (typeof rawToken === "string" && ENV_NAME.test(rawToken.trim()))
      tokenEnvName = rawToken.trim();
    else problems.push(`${at}.token_env must be an environment variable name`);
    peers[name] = {
      name,
      cardUrl,
      endpoint,
      tokenEnv: tokenEnvName,
      ...(allowPrivate ? { allowPrivate: true } : {}),
    };
  }
  return config;
}

function mcpServers(
  value: unknown,
  path: string,
  problems: Problems,
  botName: string,
  dataDir: string,
) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(`${path} must be a list`);
    return [];
  }
  const names = new Set<string>();
  return value.flatMap((item, index): McpServerConfig[] => {
    const at = `${path}[${index}]`;
    if (!isMap(item)) {
      problems.push(`${at} must be a map`);
      return [];
    }

    const name = str(item.name, `${at}.name`, problems);
    if (names.has(name)) problems.push(`${at}.name is used twice`);
    names.add(name);
    if (RESERVED_MCP_NAMES.includes(name))
      problems.push(`${at}.name "${name}" is reserved`);
    if (item.type === "http") {
      checkKeys(
        item,
        at,
        ["name", "type", "url", "bearer_env", "headers_env"],
        problems,
      );
      const url = str(item.url, `${at}.url`, problems);
      if (!validMcpUrl(url))
        problems.push(
          `${at}.url requires a public HTTPS endpoint without user info, query or fragment`,
        );
      const bearerEnv =
        typeof item.bearer_env === "string" && ENV_NAME.test(item.bearer_env)
          ? item.bearer_env
          : undefined;
      if (item.bearer_env !== undefined && !bearerEnv)
        problems.push(`${at}.bearer_env requires an environment variable name`);
      const headersEnv: Record<string, string> = {};
      const seen = new Set(bearerEnv ? ["authorization"] : []);
      if (item.headers_env !== undefined && !isMap(item.headers_env))
        problems.push(
          `${at}.headers_env must map headers to environment variable names`,
        );
      else
        for (const [key, ref] of Object.entries(item.headers_env ?? {})) {
          const lower = key.toLowerCase();
          if (
            !/^[a-z][a-z0-9_-]{0,63}$/i.test(key) ||
            /^(host|connection|content-length|transfer-encoding|upgrade|proxy-.*|trailer|te)$/i.test(
              key,
            ) ||
            seen.has(lower)
          )
            problems.push(
              `${at}.headers_env has an invalid or duplicate header`,
            );
          seen.add(lower);
          if (typeof ref !== "string" || !ENV_NAME.test(ref))
            problems.push(
              `${at}.headers_env requires environment variable names`,
            );
          else headersEnv[key] = ref;
        }
      return [{ type: "http", name, url, bearerEnv, headersEnv }];
    }
    if (item.type === "executor") {
      checkKeys(
        item,
        at,
        ["name", "type", "connection", "command", "profile"],
        problems,
      );
      const connection = str(item.connection, `${at}.connection`, problems);
      if (connection && !MCP_NAME.test(connection))
        problems.push(
          `${at}.connection must start with a letter or digit, up to 64 letters, digits, dots, underscores or hyphens`,
        );
      const profile =
        item.profile === undefined
          ? undefined
          : str(item.profile, `${at}.profile`, problems);
      if (profile && !MCP_NAME.test(profile))
        problems.push(
          `${at}.profile must be an opaque profile id (letters, digits, dots, underscores or hyphens)`,
        );
      const command =
        item.command === undefined
          ? "executor"
          : str(item.command, `${at}.command`, problems);
      return [
        {
          type: "executor",
          name,
          connection,
          command,
          profile,
          profileDir: join(
            dataDir,
            "executor-cli",
            "profiles",
            botName,
            connection,
            profile ?? "_unsigned",
          ),
        },
      ];
    }
    checkKeys(item, at, ["name", "command", "args", "env"], problems);
    return [
      {
        name,
        command: str(item.command, `${at}.command`, problems),
        args: strings(item.args, `${at}.args`, problems),
        env: envMap(item.env, `${at}.env`, problems),
      },
    ];
  });
}

export interface ParseOptions {
  env: Record<string, string | undefined>;
  /** Directory of the config file; relative paths resolve against it. */
  baseDir: string;
  configFile?: string;
  /** Overrides FIO_DATA_DIR. */
  dataDir?: string;
  pending?: ReadonlyMap<string, string>;
}

// Resolve existing ancestors too: workspaces often do not exist until startup.
export function canonicalPath(path: string): string {
  let parent = resolve(path);
  const suffix: string[] = [];
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  return join(realpathSync(parent), ...suffix);
}

export function overlaps(a: string, b: string) {
  return a === b || a.startsWith(join(b, sep)) || b.startsWith(join(a, sep));
}

export function storagePaths(bot: BotConfig, dataDir: string) {
  return [
    bot.agent.cwd,
    bot.memoryDir,
    join(dataDir, "bots", bot.name, "whatsapp-agent"),
  ];
}

export function storage(bot: BotConfig, dataDir: string) {
  return storagePaths(bot, dataDir).map(canonicalPath);
}

function tokenConflict(
  a: ChannelConfig | undefined,
  b: ChannelConfig | undefined,
  env: ParseOptions["env"],
) {
  if (!a || !b || a.type === "console" || b.type === "console") return false;
  if (a.tokenEnv === b.tokenEnv) return true;
  const left = env[a.tokenEnv]?.trim(),
    right = env[b.tokenEnv]?.trim();
  if (!left || !right) return false;
  if (left === right) return true;
  // Telegram rotations keep the numeric bot ID.
  const id = /^\d+:/.exec(left)?.[0];
  return (
    a.type === "telegram" &&
    b.type === "telegram" &&
    !!id &&
    right.startsWith(id)
  );
}

export function parseConfigDocument(text: string) {
  const doc = parseDocument(text, { logLevel: "error" });
  if (doc.has("mcp_private_hosts"))
    doc.schema.toStringOptions = { lineWidth: 0 };
  return doc;
}

function privateMcpHosts(
  doc: ReturnType<typeof parseDocument>,
  text: string,
  problems: Problems,
) {
  const node = doc.get("mcp_private_hosts", true);
  if (
    node === undefined ||
    (isScalar(node) && node.value === null && node.source === "" && !node.tag)
  )
    return [];
  if (
    !isScalar(node) ||
    typeof node.value !== "string" ||
    /[\r\n]/.test(node.value) ||
    (node.range && /[\r\n]/.test(text.slice(node.range[0], node.range[1])))
  ) {
    problems.push("mcp_private_hosts must be a single-line string");
    return [];
  }
  if (!node.value.trim()) return [];
  const hosts = node.value.split(",").map((host) => host.trim().toLowerCase());
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (
    hosts.some(
      (host) =>
        host.length > 253 ||
        !host.includes(".") ||
        !host.split(".").every((part) => label.test(part)) ||
        !URL.canParse("https://" + host) ||
        isIP(new URL("https://" + host).hostname),
    )
  ) {
    problems.push(
      "mcp_private_hosts must list exact DNS hostnames with a dot, separated by commas (no wildcards, IPs, ports, schemes or paths)",
    );
    return [];
  }
  return [...new Set(hosts)];
}

/** Keep invalid rows in place so their channel keys stay blocked and YAML indices remain stable. */
export function inspectConfig(
  text: string,
  options: ParseOptions & { editing?: boolean },
) {
  const problems: Problems = [];
  if (options.editing) problems.preserveUnknown = true;
  let raw: unknown;
  const doc = parseConfigDocument(text);
  if (doc.errors.length)
    throw new Error("Invalid config: could not parse YAML");
  const mcpPrivateHosts = privateMcpHosts(doc, text, problems);
  if (problems.length) throw invalidConfig(problems);
  try {
    raw = doc.toJS();
  } catch {
    throw new Error("Invalid config: could not parse YAML");
  }
  const at = (path: string | undefined) => resolve(options.baseDir, path ?? "");
  const dataDir = at(options.dataDir ?? options.env.FIO_DATA_DIR ?? "data");
  if (!isMap(raw))
    throw new Error("Invalid config: the file must be a map with a bots list");
  checkKeys(
    raw,
    "config",
    ["bots", "retired_bots", "reserved_token_envs", "mcp_private_hosts", "a2a"],
    problems,
  );
  const a2a = a2aConfig(raw.a2a, problems);
  const reservedTokenEnvs = strings(
    raw.reserved_token_envs,
    "reserved_token_envs",
    problems,
  );
  if (!reservedTokenEnvs.every((name) => ENV_REF_NAME.test(name)))
    problems.push("reserved_token_envs requires environment variable names");
  const retired = raw.retired_bots ?? [];
  if (
    !Array.isArray(retired) ||
    !retired.every(
      (entry) =>
        isMap(entry) &&
        typeof entry.name === "string" &&
        Array.isArray(entry.paths) &&
        entry.paths.every((p: unknown) => typeof p === "string"),
    )
  )
    throw new Error(
      "Invalid config: expected retired_bots entries with name and paths.",
    );
  // Retired paths were canonical at removal. Keep those reservations even
  // if a path has since become a broken link, and guard live aliases too.
  const reserved = new Set<string>();
  for (const entry of retired) {
    for (const value of entry.paths) {
      const path = at(value);
      reserved.add(path);
      try {
        reserved.add(canonicalPath(path));
      } catch {
        // Active paths that cannot resolve are rejected per bot below.
      }
    }
  }
  const reservedPaths = [...reserved];
  const list = Array.isArray(raw.bots) ? raw.bots : [];
  if (!Array.isArray(raw.bots) || (!list.length && !retired.length))
    problems.push("bots must list at least one bot");
  if (problems.length) throw invalidConfig(problems);
  const errors: Problems[] = list.map(() => []);
  const bots = list.map((item, index): BotConfig => {
    const problems = errors[index];
    if (options.editing) problems.preserveUnknown = true;
    const path = `bots[${index}]`;
    const value = isMap(item) ? item : {};
    if (!isMap(item)) problems.push(`${path} must be a map`);
    checkKeys(
      value,
      path,
      [
        "name",
        "enabled",
        "timezone",
        "channel",
        "agent",
        "mcp_servers",
        "memory_dir",
        "session",
        "approvals",
        "progress_messages",
        "soul",
        "a2a_peers",
      ],
      problems,
    );
    const name = str(value.name, `${path}.name`, problems, `bot${index}`);
    if (!BOT_NAME.test(name))
      problems.push(`${path}.name must be letters, digits, - or _`);
    const defaults = botDefaults(name, dataDir);
    let timezone: string | undefined;
    if (value.timezone !== undefined) {
      timezone = str(value.timezone, `${path}.timezone`, problems, "UTC");
      try {
        if (!/^[a-z]/i.test(timezone)) throw new Error();
        new Intl.DateTimeFormat("en", { timeZone: timezone });
      } catch {
        problems.push(`${path}.timezone is not a known IANA time zone`);
      }
    }
    const agent = isMap(value.agent) ? value.agent : {};
    if (!isMap(value.agent)) problems.push(`${path}.agent is required`);
    checkKeys(
      agent,
      `${path}.agent`,
      ["command", "args", "env", "cwd", "idle_exit_minutes", "model", "effort"],
      problems,
    );
    function directory(field: string, dir: unknown, fallback: string) {
      if (dir === undefined) return fallback;
      if (typeof dir === "string" && dir.trim()) return at(dir);
      problems.push(`${path}.${field} must be a non-empty path`);
      return fallback;
    }
    const session = isMap(value.session) ? value.session : {};
    checkKeys(
      session,
      `${path}.session`,
      ["idle_rotate_hours", "max_turns", "max_context_tokens"],
      problems,
    );
    const approvals = isMap(value.approvals) ? value.approvals : {};
    checkKeys(approvals, `${path}.approvals`, ["timeout_minutes"], problems);
    const positive = (n: number) => n > 0;
    const token = isMap(value.channel) ? value.channel.token_env : undefined;
    const declared = typeof token === "string" ? token.trim() : "";
    if (value.enabled !== undefined && typeof value.enabled !== "boolean")
      problems.push(`${path}.enabled must be true or false`);
    return {
      name,
      enabled: value.enabled === undefined || value.enabled === true,
      ...(timezone ? { timezone } : {}),
      channel: channelConfig(value.channel, `${path}.channel`, problems),
      ...(token != null && !ENV_NAME.test(declared)
        ? { invalidTokenEnv: declared }
        : {}),
      agent: {
        model:
          agent.model === undefined
            ? undefined
            : str(agent.model, `${path}.agent.model`, problems),
        effort:
          agent.effort === undefined
            ? undefined
            : str(agent.effort, `${path}.agent.effort`, problems),
        command: str(agent.command, `${path}.agent.command`, problems),
        args: strings(agent.args, `${path}.agent.args`, problems),
        env: envMap(agent.env, `${path}.agent.env`, problems),
        cwd: directory("agent.cwd", agent.cwd, defaults.agent.cwd),
        idleExitMinutes: num(
          agent.idle_exit_minutes,
          `${path}.agent.idle_exit_minutes`,
          problems,
          15,
          positive,
          "a positive number",
        ),
      },
      mcpServers: mcpServers(
        value.mcp_servers,
        `${path}.mcp_servers`,
        problems,
        name,
        dataDir,
      ),
      a2aPeers: (() => {
        const rawPeers = strings(
          value.a2a_peers,
          `${path}.a2a_peers`,
          problems,
        );
        const seenPeers = new Set<string>();
        const out: string[] = [];
        for (const peer of rawPeers) {
          const trimmed = peer.trim();
          if (!trimmed || !Object.hasOwn(a2a.peers, trimmed)) {
            problems.push(
              `${path}.a2a_peers references unknown peer "${peer}"`,
            );
            continue;
          }
          if (seenPeers.has(trimmed)) {
            problems.push(
              `${path}.a2a_peers lists "${trimmed}" more than once`,
            );
            continue;
          }
          seenPeers.add(trimmed);
          out.push(trimmed);
        }
        return out;
      })(),
      memoryDir: directory("memory_dir", value.memory_dir, defaults.memoryDir),
      session: {
        idleRotateHours: num(
          session.idle_rotate_hours,
          `${path}.session.idle_rotate_hours`,
          problems,
          6,
          positive,
          "a positive number",
        ),
        maxTurns: num(
          session.max_turns,
          `${path}.session.max_turns`,
          problems,
          40,
          (n) => Number.isInteger(n) && n > 0,
          "a positive integer",
        ),
        maxContextTokens: num(
          session.max_context_tokens,
          `${path}.session.max_context_tokens`,
          problems,
          100_000,
          (n) => Number.isInteger(n) && n >= 0,
          "0 (off) or a positive integer",
        ),
      },
      approvals: {
        timeoutMinutes: num(
          approvals.timeout_minutes,
          `${path}.approvals.timeout_minutes`,
          problems,
          10,
          positive,
          "a positive number",
        ),
      },
      progressMessages: bool(
        value.progress_messages,
        `${path}.progress_messages`,
        problems,
        false,
      ),
      ...(value.soul === undefined
        ? {}
        : typeof value.soul === "string" && SOUL_NAME.test(value.soul)
          ? { soul: value.soul }
          : (problems.push(
              `${path}.soul must be a file name (letters, digits, - or _) under <data_dir>/souls`,
            ),
            {})),
    };
  });
  // Use only an in-memory view for conflict checks. Never export saved
  // credentials into process.env or a child process.
  const channelEnv = { ...options.env };
  const managedMcp = new Set<string>();
  const privateValues = new Set<string>();
  const credential = (ref: string) =>
    options.pending?.get(ref) ?? readSecret(dataDir, ref);
  for (const [index, bot] of bots.entries()) {
    const channel = bot.channel;
    if (channel && channel.type !== "console" && secretKind(channel.tokenEnv)) {
      try {
        if (secretKind(channel.tokenEnv) !== channel.type) throw new Error();
        const value = credential(channel.tokenEnv)!;
        channelEnv[channel.tokenEnv] = value;
        privateValues.add(value);
      } catch {
        errors[index].push(
          `bots[${index}] has an unavailable gateway credential`,
        );
      }
    }
    for (const server of bot.mcpServers) {
      if (server.type !== "http") continue;
      const entries: [string | undefined, string][] = Object.entries(
        server.headersEnv,
      );
      if (server.bearerEnv) entries.push([undefined, server.bearerEnv]);
      for (const [header, ref] of entries) {
        const kind = secretKind(ref);
        if (!kind) continue;
        try {
          if (
            !allowsHeader(ref, server.url, header, server.headersEnv, bot.name)
          )
            throw new Error();
          const stored = credential(ref)!;
          const value =
            kind === "custom" ? customBearer(stored, server.url) : stored;
          if (kind === "oauth" || kind === "login") {
            const c = JSON.parse(value);
            if (
              !(kind === "login"
                ? verifiedCustomOauth(c, bot.name, server.name, server.url)
                : verifiedExecutorOauth(c, c.executorUrl))
            )
              throw new Error();
            for (const token of [c.access, c.refresh])
              if (token) privateValues.add(token);
          } else privateValues.add(value);
          managedMcp.add(ref);
          channelEnv[ref] = value;
        } catch {
          errors[index].push(
            `bots[${index}] has an invalid or unavailable MCP credential`,
          );
        }
      }
    }
  }
  if (
    a2a.serve &&
    !bots.some((bot) => bot.name === a2a.serve!.bot && bot.enabled)
  )
    throw invalidConfig(["a2a.serve.bot must name an enabled bot"]);
  const a2aTokenEnvs: string[] = [];
  const a2aCredentials = [
    ...Object.values(a2a.peers).map((peer) => ({
      ...peer,
      path: `a2a.peers.${peer.name}`,
    })),
    ...(a2a.serve?.allow ?? []).map((peer) => ({
      ...peer,
      path: `a2a.serve.allow.${peer.name}`,
    })),
  ];
  for (const peer of a2aCredentials) {
    if (!peer.tokenEnv) continue;
    a2aTokenEnvs.push(peer.tokenEnv);
    if (secretKind(peer.tokenEnv)) {
      try {
        if (secretKind(peer.tokenEnv) !== "a2a") throw new Error();
        const value = credential(peer.tokenEnv)!;
        channelEnv[peer.tokenEnv] = value;
        privateValues.add(value);
      } catch {
        throw invalidConfig([`${peer.path} has an unavailable credential`]);
      }
    }
  }
  const web = webVariables(channelEnv, dataDir);
  for (const peer of a2aCredentials) {
    if (peer.tokenEnv && web(peer.tokenEnv))
      throw invalidConfig([
        `${peer.path}.token_env conflicts with a web credential`,
      ]);
  }
  const reservedNames = [
    ...new Set([
      ...reservedTokenEnvs,
      ...a2aTokenEnvs,
      ...Object.keys(options.env).filter(
        (name) =>
          web(name) || privateValues.has(options.env[name]?.trim() ?? ""),
      ),
    ]),
  ];
  // Keep config-wide policy out of each bot's enumerable settings.
  if (reservedNames.length)
    for (const bot of bots)
      Object.defineProperty(bot, "reservedTokenEnvs", {
        value: reservedNames,
      });
  const blocked = channelVariables(bots, channelEnv, [
    ...reservedTokenEnvs,
    ...a2aTokenEnvs,
  ]);
  for (const [index, bot] of bots.entries()) {
    if (bot.agent.env.FIO_PROFILE !== undefined) {
      try {
        agentEnv(bot, bots, options.env);
      } catch {
        errors[index].push(
          `bots[${index}] has an invalid managed profile environment`,
        );
      }
    }
    if (bot.channel?.tokenEnv && web(bot.channel.tokenEnv))
      errors[index].push(
        `bots[${index}].channel.token_env conflicts with a web credential`,
      );
    // Setup compares diagnostics across edits. Identify each conflict by
    // position so an existing error cannot mask another or disclose values.
    if (options.editing) {
      const entries = Object.entries(bot.agent.env);
      for (const [entry, [name, value]] of entries.entries()) {
        const path = `bots[${index}].agent.env[${entry}]`;
        if (blocked(name))
          errors[index].push(`${path} conflicts with a channel token variable`);
        for (const ref of value.matchAll(ENV_REF)) {
          if (blocked(ref[1]))
            errors[index].push(
              `${path} reference at offset ${ref.index} conflicts with a channel token variable`,
            );
        }
      }
    }
    for (const [position, server] of bot.mcpServers.entries()) {
      const path = `bots[${index}].mcp_servers[${position}]`;
      function checkRef(field: string, ref: string) {
        if (
          (secretKind(ref) && server.type !== "http") ||
          (!managedMcp.has(ref) &&
            privateValues.has(options.env[ref]?.trim() ?? ""))
        )
          errors[index].push(
            `${path}.${field} cannot reuse a private credential`,
          );
        if (web(ref))
          errors[index].push(
            `${path}.${field} cannot reference web credentials`,
          );
        else if (blocked(ref))
          errors[index].push(
            `${path}.${field} cannot reference channel token variables`,
          );
      }
      if (server.type === "http") {
        if (server.bearerEnv) checkRef("bearer_env", server.bearerEnv);
        for (const [entry, ref] of Object.values(server.headersEnv).entries())
          checkRef(`headers_env[${entry}]`, ref);
      } else if (server.type !== "executor") {
        for (const [entry, value] of Object.values(server.env).entries())
          for (const ref of value.matchAll(ENV_REF))
            checkRef(`env[${entry}] reference at offset ${ref.index}`, ref[1]);
      }
    }
  }
  const configFile = options.configFile && canonicalPath(options.configFile);
  const databaseFiles = ["fio.sqlite", "fio.sqlite-wal", "fio.sqlite-shm"].map(
    (file) => canonicalPath(join(dataDir, file)),
  );
  if (configFile && databaseFiles.some((file) => overlaps(configFile, file)))
    throw new Error("The config path conflicts with the database.");
  const privatePaths = [
    "profiles",
    "credentials",
    ".restart",
    "readiness.json",
    "web.json",
    "executor-cli",
  ].map((name) => join(canonicalPath(dataDir), name));
  if (configFile && privatePaths.some((path) => overlaps(configFile, path)))
    throw new Error("Config path overlaps private Fio storage.");
  const paths = bots.map((bot, index) =>
    storagePaths(bot, dataDir).map((path) => {
      try {
        return canonicalPath(path);
      } catch {
        errors[index].push(
          `bots[${index}] cannot resolve workspace or memory directory`,
        );
        return path;
      }
    }),
  );
  for (const [i, bot] of bots.entries()) {
    const problems = errors[i];
    const [workspace, memory, state] = paths[i];
    // A project may contain the database, but the file itself cannot be
    // a directory, even before the first startup creates it.
    if (
      paths[i].some((path) =>
        databaseFiles.some(
          (file) => path === file || path.startsWith(join(file, sep)),
        ),
      )
    )
      problems.push(
        `bots[${i}] workspace, memory or channel state requires the shared database to be a directory`,
      );
    // Older Telegram projects run from a project root containing the
    // entire data directory, with memory in its default location.
    const storage = join(
      workspace,
      relative(bot.agent.cwd, dataDir),
      "bots",
      bot.name,
    );
    const projectRoot =
      !options.editing &&
      bot.channel?.type === "telegram" &&
      list[i]?.memory_dir === undefined &&
      dataDir.startsWith(join(bot.agent.cwd, sep)) &&
      dataDir !== bot.agent.cwd &&
      memory === join(storage, "memory") &&
      state === join(storage, "whatsapp-agent");
    const nestedSelf = options.editing || bot.channel?.type !== "console";
    function selfConflict(a: string, b: string) {
      return a === b || (nestedSelf && overlaps(a, b));
    }
    if (
      !projectRoot &&
      (selfConflict(workspace, memory) || selfConflict(workspace, state))
    )
      problems.push(
        `bots[${i}] workspace overlaps its memory or channel state`,
      );
    else if (
      !projectRoot &&
      configFile &&
      paths[i].some((path) => overlaps(path, configFile))
    )
      problems.push(
        `bots[${i}] workspace, memory or channel state overlaps the config file`,
      );
    else if (options.editing) {
      try {
        if (overlaps(workspace, canonicalPath(join(dataDir, "harnesses"))))
          problems.push(
            `bots[${i}] workspace overlaps the harness installation directory`,
          );
      } catch {
        problems.push(
          `bots[${i}] cannot resolve harness installation directory`,
        );
      }
    }
    if (
      paths[i].some((path) =>
        privatePaths.some(
          (p) =>
            path === p ||
            path.startsWith(join(p, sep)) ||
            (options.editing &&
              (path !== workspace || !selfConflict(workspace, memory)) &&
              overlaps(path, p)),
        ),
      )
    )
      problems.push(
        `bots[${i}] workspace, memory or channel state overlaps private Fio storage`,
      );
    if (selfConflict(memory, state))
      problems.push(`bots[${i}] memory overlaps its channel state`);
    if (
      retired.some(
        (entry) => entry.name.toLowerCase() === bot.name.toLowerCase(),
      ) ||
      paths[i].some((path) =>
        reservedPaths.some((other) => overlaps(path, other)),
      )
    )
      problems.push(
        `bots[${i}] cannot reuse a retired bot name, workspace or memory directory`,
      );
    for (let j = 0; j < i; j++) {
      const other = bots[j];
      function conflict(message: (index: number, peer: number) => string) {
        errors[i].push(message(i, j));
        errors[j].push(message(j, i));
      }
      if (other.name.toLowerCase() === bot.name.toLowerCase())
        conflict(
          (index) => `bots[${index}].name "${bots[index].name}" is used twice`,
        );
      if (
        bot.invalidTokenEnv === undefined &&
        other.invalidTokenEnv === undefined &&
        tokenConflict(bot.channel, other.channel, channelEnv)
      )
        conflict(
          (index, peer) =>
            `bots[${index}].channel.token_env conflicts with bots[${peer}] (same token or bot)`,
        );
      const nested =
        options.editing ||
        (bot.channel?.type !== "console" && other.channel?.type !== "console");
      if (
        paths[i].some((a) =>
          paths[j].some((b) => a === b || (nested && overlaps(a, b))),
        )
      )
        conflict(
          (index, peer) =>
            `bots[${index}] workspace, memory or channel state overlaps bots[${peer}]`,
        );
    }
  }
  return {
    dataDir,
    bots,
    mcpPrivateHosts,
    a2a,
    errors,
    reservedPaths,
    configFile,
    ...(configFile ? { configDigest: hash("sha256", text) } : {}),
    // Login can still run after the last bot (and its denylist) is removed.
    ...(!bots.length ? { reservedTokenEnvs: reservedNames } : {}),
  };
}

function invalidConfig(problems: string[]) {
  return new Error(
    `Invalid config:\n${problems.map((line) => `- ${line}`).join("\n")}`,
  );
}

export function parseConfig(text: string, options: ParseOptions): FioConfig {
  const { dataDir, bots, errors, mcpPrivateHosts, a2a } = inspectConfig(
    text,
    options,
  );
  const problems = errors.flat();
  if (problems.length) throw invalidConfig(problems);
  return { dataDir, bots, mcpPrivateHosts, a2a };
}

/** `--config <path>`, then FIO_CONFIG, then ./fio.yaml. */
export function configPath(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  cwd: string,
) {
  const flag = argv.indexOf("--config");
  const value = flag >= 0 ? argv[flag + 1] : undefined;
  if (flag >= 0 && !value?.trim()) throw new Error("--config requires a path");
  return resolve(cwd, value ?? env.FIO_CONFIG ?? "fio.yaml");
}

export function loadConfig(
  file: string,
  env: Record<string, string | undefined> = process.env,
) {
  return parseConfig(readFileSync(file, "utf8"), {
    env,
    baseDir: dirname(file),
  });
}

/** Replaces `${VAR}` references. A missing variable becomes empty. */
export function resolveRefs(
  value: string,
  env: Record<string, string | undefined>,
  check?: (name: string) => void,
) {
  return value.replace(ENV_REF, (_, name: string) => {
    check?.(name);
    return env[name] ?? "";
  });
}

function channelVariables(
  bots: readonly BotConfig[],
  env: ParseOptions["env"],
  reserved: readonly string[] = [],
) {
  const values = new Set<string>();
  const blocked = new Set<string>();
  function block(name: string | undefined) {
    if (!name) return;
    const token = Object.hasOwn(env, name) ? env[name]?.trim() : undefined;
    if (token) values.add(token);
    blocked.add(name);
    blocked.add(`${name}_FILE`);
  }
  for (const name of reserved) block(name);
  for (const other of bots) {
    block(other.channel?.tokenEnv);
    block(other.invalidTokenEnv);
  }
  return (name: string) =>
    blocked.has(name) || values.has(env[name]?.trim() ?? "");
}

/**
 * The agent gets basic process variables and explicit agent.env only.
 */
export function agentEnv(
  bot: BotConfig,
  bots: readonly BotConfig[],
  env: Record<string, string | undefined> = process.env,
) {
  const out: Record<string, string> = {};
  const channel = channelVariables(
    bots,
    env,
    bot.reservedTokenEnvs ?? bots[0]?.reservedTokenEnvs,
  );
  const web = webVariables(env);
  const blocked = (name: string) =>
    !!secretKind(name) || channel(name) || web(name);
  // Do not leak unrelated service credentials to subprocesses.
  for (const name of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "TERM",
    "TZ",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ]) {
    const value = env[name];
    if (value !== undefined && !blocked(name)) out[name] = value;
  }
  for (const [name, value] of Object.entries(bot.agent.env)) {
    if (
      blocked(name) ||
      [...value.matchAll(ENV_REF)].some((ref) => blocked(ref[1]!))
    )
      continue;
    const only =
      value.startsWith("${") &&
      value.endsWith("}") &&
      !value.slice(2, -1).includes("}");
    if (only && env[value.slice(2, -1)] === undefined) continue;
    out[name] = resolveRefs(value, env);
  }
  return isolateProfileEnv(bot, out);
}
