import { existsSync } from "node:fs";
import { basename } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "../config.js";
import type { OauthOptions } from "../mcp-oauth.js";
import { secretKind } from "../secrets.js";
import { McpCredentialError, runtimeServers } from "./mcp.js";
import { McpOauthProxy } from "./mcp-proxy.js";
import { SessionSetupError } from "./options.js";

/**
 * The real state of one configured MCP server, from a handshake that only
 * sends `initialize` and `tools/list`. Never `tools/call`.
 */
export type McpHealth =
  | { state: "connected"; tools: number; partial?: true }
  | { state: "unauthorized" }
  | { state: "forbidden" }
  | { state: "signin" }
  | { state: "setup" }
  | { state: "timeout"; seconds: number }
  | { state: "unreachable" }
  | { state: "failed" }
  | { state: "error"; status?: number }
  | { state: "unsupported" }
  | { state: "unchecked" };

export interface McpServerHealth {
  name: string;
  health: McpHealth;
}

export interface McpHealthOptions {
  botName?: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  /** The running agent's capabilities. Unknown while no agent runs. */
  capabilities?: acp.AgentCapabilities;
  /** Working directory for stdio servers. */
  cwd?: string;
  /** Per server, including credential lookup. */
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  oauth?: OauthOptions;
  /** Check current credentials without refreshing or writing Fio state. */
  readOnly?: boolean;
}

export const MCP_HEALTH_TIMEOUT_MS = 5000;
const MAX_PAGES = 20;

// Starting a package runner could download and install code. Never do it to check.
export function packageRunner(command: string) {
  return /^(npx|npm|pnpm|yarn|bunx?|uvx?|pipx|deno)(\.cmd|\.exe)?$/i.test(
    basename(command),
  );
}

export function checkMcpServers(
  servers: McpServerConfig[],
  options: McpHealthOptions,
): Promise<McpServerHealth[]> {
  return Promise.all(
    servers.map(async (server) => ({
      name: server.name,
      health: await checkMcpServer(server, options),
    })),
  );
}

async function checkMcpServer(
  server: McpServerConfig,
  options: McpHealthOptions,
): Promise<McpHealth> {
  if (
    server.type === "http" &&
    options.capabilities &&
    options.capabilities.mcpCapabilities?.http !== true
  )
    return { state: "unsupported" };
  if (server.type !== "http" && packageRunner(server.command))
    return { state: "unchecked" };
  const timeoutMs = options.timeoutMs ?? MCP_HEALTH_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const stop = () => deadline.abort();
  const expired = new Promise<McpHealth>((resolve) =>
    deadline.signal.addEventListener(
      "abort",
      () => resolve({ state: "timeout", seconds: Math.ceil(timeoutMs / 1000) }),
      { once: true },
    ),
  );
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener("abort", stop, { once: true });
  // Use the same DNS-pinned connection as a live session. An injected
  // transport handles its own connections in isolated checks.
  const proxy =
    !options.fetch &&
    server.type === "http" &&
    secretKind(server.bearerEnv ?? "") === "login"
      ? new McpOauthProxy()
      : undefined;
  let close: (() => Promise<void>) | undefined;
  const run = async (): Promise<McpHealth> => {
    let spec: acp.McpServer;
    try {
      [spec] = await runtimeServers(
        [server],
        { mcpCapabilities: { http: true } },
        options.env,
        options.dataDir,
        {
          ...options.oauth,
          botName: options.botName,
          readOnly: options.readOnly,
          proxy,
          signal: deadline.signal,
        },
      );
    } catch (error) {
      if (error instanceof McpCredentialError) return { state: "signin" };
      if (error instanceof SessionSetupError) return { state: "setup" };
      throw error;
    }
    deadline.signal.throwIfAborted();
    const transport = mcpTransport(server, spec, options);
    const client = new Client({ name: "fio-status", version: "1.0.0" });
    close = () => client.close().catch(() => {});
    const request = { signal: deadline.signal, timeout: timeoutMs };
    await client.connect(transport, request);
    let tools = 0;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listTools(
        cursor ? { cursor } : undefined,
        request,
      );
      tools += result.tools.length;
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return { state: "connected", tools, ...(cursor && { partial: true }) };
  };
  try {
    return await Promise.race([
      run().catch((error) => classify(error, server.type === "http")),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    // Closing a stdio server can wait for it to exit. Do not hold the answer.
    proxy?.close();
    void close?.();
  }
}

export function mcpTransport(
  server: McpServerConfig,
  spec: acp.McpServer,
  options: Pick<McpHealthOptions, "fetch" | "cwd">,
): Transport {
  if ("type" in spec && spec.type === "http") {
    const kind = server.type === "http" && secretKind(server.bearerEnv ?? "");
    const pinned = kind === "custom" || kind === "login";
    const endpoint = new URL(spec.url);
    return new StreamableHTTPClientTransport(endpoint, {
      requestInit: {
        headers: Object.fromEntries(
          spec.headers.map((header) => [header.name, header.value]),
        ),
      },
      // The SDK can retry even a same-origin redirect at a different path.
      fetch: pinned
        ? async (url, init) => {
            if (String(url) !== endpoint.href)
              throw new Error("MCP URL changed");
            const response = await (options.fetch ?? fetch)(url, {
              ...init,
              redirect: "error",
            });
            if (
              response.redirected ||
              (response.status >= 300 && response.status < 400)
            ) {
              await response.body?.cancel();
              throw new Error("MCP redirect refused");
            }
            return response;
          }
        : options.fetch,
      // Credentials never follow a redirect to another origin.
      redirectPolicy: "same-origin",
      reconnectionOptions: {
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
  }
  if ("type" in spec) throw new Error("Unsupported MCP transport");
  return new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    env: Object.fromEntries(spec.env.map((item) => [item.name, item.value])),
    // Setup can run before the bot's workspace exists.
    cwd: options.cwd && existsSync(options.cwd) ? options.cwd : undefined,
    // Server output may hold private data. Never forward it.
    stderr: "ignore",
  });
}

// Only fixed states leave this function. Error text may hold URLs or tokens.
function classify(error: unknown, http: boolean): McpHealth {
  if (error instanceof StreamableHTTPError) {
    if (error.code === 401) return { state: "unauthorized" };
    if (error.code === 403) return { state: "forbidden" };
    return error.code && error.code > 0
      ? { state: "error", status: error.code }
      : { state: "error" };
  }
  if (error instanceof UnauthorizedError) return { state: "unauthorized" };
  if (error instanceof McpError) {
    if (!http && error.code === ErrorCode.ConnectionClosed)
      return { state: "failed" };
    return { state: "error" };
  }
  if (!http) return { state: "failed" };
  if (error instanceof TypeError) return { state: "unreachable" };
  return { state: "error" };
}

export function describeMcpHealth(health: McpHealth): string {
  switch (health.state) {
    case "connected":
      return `connected (${health.tools}${health.partial ? "+" : ""} tool${health.tools === 1 && !health.partial ? "" : "s"})`;
    case "unauthorized":
      return "needs sign-in (access was refused)";
    case "forbidden":
      return "access denied (check this account's permissions)";
    case "signin":
      return "unavailable, needs sign-in again (run fio setup, then MCP)";
    case "setup":
      return "unavailable, missing setting (check this bot's MCP settings)";
    case "timeout":
      return `no answer within ${health.seconds} s`;
    case "unreachable":
      return "cannot reach the server (network error)";
    case "failed":
      return "failed to start";
    case "error":
      return health.status
        ? `server error (HTTP ${health.status})`
        : "unexpected answer (not a working MCP server)";
    case "unsupported":
      return "off (this harness cannot use HTTP MCP)";
    case "unchecked":
      return "not checked (package runners are not started)";
  }
}
