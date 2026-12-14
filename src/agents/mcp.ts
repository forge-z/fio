import { aborted } from "node:util";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { resolveRefs, type McpServerConfig } from "../config.js";
import { webVariables } from "../web/config.js";
import {
  allowsHeader,
  customBearer,
  readSecret,
  refreshSecret,
  secretKind,
} from "../secrets.js";
import {
  ensureMcpOauthAccess,
  McpOauthError,
  type McpOauthCredential,
  type OauthOptions,
} from "../mcp-oauth.js";
import { SessionSetupError } from "./options.js";

/** A saved MCP credential is missing, unreadable or could not be refreshed. */
export class McpCredentialError extends SessionSetupError {}
class McpEnvironmentError extends SessionSetupError {}

type Log = (line: string) => void;
// Server names are user-controlled; diagnostics carry only fixed fields.
function report(error: unknown, log?: Log) {
  const d = error instanceof McpOauthError ? error.diagnostic : undefined;
  log?.(
    d
      ? `MCP OAuth refresh: stage=${d.stage} category=${d.category} duration=${d.ms}ms.`
      : "MCP OAuth refresh: stage=unknown category=internal.",
  );
}
function oauthSecret(dataDir: string, ref: string) {
  let previous: string;
  return {
    read(): McpOauthCredential {
      try {
        previous = readSecret(dataDir, ref)!;
        const value = JSON.parse(previous);
        if (value && typeof value === "object") return value;
      } catch {}
      const error = new McpOauthError(
        "Sign in to Executor again.",
        "unreadable",
      );
      error.diagnostic = { stage: "read", category: "unreadable", ms: 0 };
      throw error;
    },
    write: (credential: McpOauthCredential) =>
      refreshSecret(dataDir, ref, previous, JSON.stringify(credential)),
  };
}

const LEAD = 5 * 60_000;
const DAY = 24 * 60 * 60_000;
/**
 * Refresh this bot's configured OAuth credentials 5 minutes before expiry so
 * tasks rarely refresh inline. Failures stop the timer for that credential;
 * tokens living less than 5 minutes are left to the task path.
 */
export function startMcpOauthRefresh(
  servers: McpServerConfig[],
  dataDir: string,
  options: OauthOptions & { log?: Log } = {},
) {
  const { log, now: _, ...oauth } = options;
  let stopped = false;
  const cancel = new AbortController();
  const timers = new Set<NodeJS.Timeout>();
  for (const server of servers) {
    if (server.type !== "http") continue;
    const ref = server.bearerEnv;
    if (
      !ref ||
      secretKind(ref) !== "oauth" ||
      !allowsHeader(ref, server.url, undefined, server.headersEnv)
    )
      continue;
    const secret = oauthSecret(dataDir, ref);
    const left = () => (secret.read().expires ?? NaN) - Date.now();
    const tick = async () => {
      try {
        if (!(left() > LEAD)) {
          await ensureMcpOauthAccess({
            ...oauth,
            ...secret,
            resource: secret.read().executorUrl,
            refreshBefore: LEAD,
            cancel: cancel.signal,
          });
          if (!(left() > LEAD)) return;
        }
        if (stopped) return;
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            void tick();
          },
          Math.min(left() - LEAD, DAY),
        );
        timer.unref();
        timers.add(timer);
      } catch (error) {
        if (!stopped) report(error, log);
      }
    };
    void tick();
  }
  return {
    stop() {
      stopped = true;
      cancel.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

function checkHeader(value: string | undefined) {
  if (value && /[^ -~]/.test(value))
    throw new SessionSetupError("Invalid MCP header value");
}

export function sessionServers(
  servers: McpServerConfig[],
  capabilities: acp.AgentCapabilities,
  env: NodeJS.ProcessEnv,
): acp.McpServer[] {
  const web = webVariables(env);
  function check(name: string) {
    if (web(name))
      throw new SessionSetupError("MCP cannot reference web credentials");
  }
  return servers.map((server): acp.McpServer => {
    if (server.type !== "http") {
      // Check every reference before treating a missing value as recoverable.
      let missing = false;
      const variables = Object.entries(server.env).map(([name, value]) => ({
        name,
        value: resolveRefs(value, env, (ref) => {
          check(ref);
          if (secretKind(ref))
            throw new SessionSetupError(
              "Private MCP credentials cannot be used in stdio",
            );
          if (!env[ref]?.trim()) missing = true;
        }),
      }));
      if (missing)
        throw new McpEnvironmentError("Missing MCP environment variable");
      return {
        name: server.name,
        command: server.command,
        args: server.args,
        env: variables,
      };
    }
    if (capabilities.mcpCapabilities?.http !== true)
      throw new SessionSetupError(
        "HTTP MCP requires an agent advertising mcpCapabilities.http",
      );
    function header(ref: string) {
      check(ref);
      const value = env[ref];
      if (!value?.trim())
        throw new McpEnvironmentError(
          "Missing MCP header environment variable",
        );
      checkHeader(value);
      return value;
    }
    const headers: acp.HttpHeader[] = [];
    if (server.bearerEnv)
      headers.push({
        name: "Authorization",
        value: `Bearer ${header(server.bearerEnv)}`,
      });
    for (const [name, ref] of Object.entries(server.headersEnv))
      headers.push({ name, value: header(ref) });
    return { name: server.name, type: "http", url: server.url, headers };
  });
}

// Resolve one server at a time. A private header must never become part
// of the environment used to expand a different server's references.
export async function runtimeServers(
  servers: McpServerConfig[],
  capabilities: acp.AgentCapabilities,
  env: NodeJS.ProcessEnv,
  dataDir: string,
  options: OauthOptions & {
    signal?: AbortSignal;
    log?: Log;
    /** Relay sessions may omit a server. Setup and health checks stay strict. */
    onUnavailable?: (index: number) => void;
  } = {},
) {
  const { signal, log, onUnavailable, ...oauth } = options;
  const result: acp.McpServer[] = [];
  const web = webVariables(env);
  serverLoop: for (const [index, server] of servers.entries()) {
    signal?.throwIfAborted();
    let spec = server;
    let scoped = env;
    if (server.type === "http" && capabilities.mcpCapabilities?.http === true) {
      const refs: [string | undefined, string][] = Object.entries(
        server.headersEnv,
      );
      if (server.bearerEnv) refs.push([undefined, server.bearerEnv]);
      // Validate all references before a missing value can skip the server.
      for (const [header, ref] of refs) {
        if (web(ref))
          throw new SessionSetupError("MCP cannot reference web credentials");
        if (!secretKind(ref)) checkHeader(env[ref]);
        else if (!allowsHeader(ref, server.url, header, server.headersEnv))
          throw new McpCredentialError("Invalid MCP credential binding");
      }
      scoped = { ...env };
      for (const [, ref] of refs) {
        const kind = secretKind(ref);
        if (!kind) continue;
        try {
          if (kind !== "oauth") {
            const value = readSecret(dataDir, ref)!;
            scoped[ref] =
              kind === "custom" ? customBearer(value, server.url) : value;
          } else {
            const secret = oauthSecret(dataDir, ref);
            const url = secret.read().executorUrl;
            const access = ensureMcpOauthAccess({
              ...oauth,
              ...secret,
              resource: url,
            });
            // Only stop this caller's wait; a rotating grant may be shared.
            scoped[ref] = signal
              ? await Promise.race([
                  access,
                  aborted(signal, access).then((): never => {
                    throw signal.reason;
                  }),
                ])
              : await access;
            spec = { ...server, url };
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (kind === "oauth") {
            if (
              !(error instanceof McpOauthError) ||
              error.category === "cancelled"
            )
              throw error;
            report(error, log);
          }
          if (!onUnavailable)
            throw new McpCredentialError(
              "MCP credential unavailable. Check this bot's MCP settings.",
            );
          onUnavailable(index);
          continue serverLoop;
        }
      }
      signal?.throwIfAborted();
    }
    try {
      result.push(...sessionServers([spec], capabilities, scoped));
    } catch (error) {
      if (!onUnavailable || !(error instanceof McpEnvironmentError))
        throw error;
      onUnavailable(index);
    }
  }
  signal?.throwIfAborted();
  return result;
}
