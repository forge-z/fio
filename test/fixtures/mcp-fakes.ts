/**
 * Local fake MCP servers for the MCP health check. Nothing leaves 127.0.0.1.
 *
 * - `startHttpMcp(mode)`: streamable HTTP endpoint answering JSON. Modes:
 *   `ok` (initialize + tools/list), `call` (also tools/call), `401`, `403`, `500` and
 *   `hang` (accepts the request and never answers).
 * - `STDIO_MCP`: stdio server script. The first argument picks the mode:
 *   `ok`, `exit` (prints a fake secret to stderr and exits 3) or `hang`.
 *   `FAKE_MCP_LOG` collects every JSON-RPC method it receives.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "../../src/config.js";

export const STDIO_MCP = fileURLToPath(
  new URL("./stdio-mcp.ts", import.meta.url),
);

export const TOOLS = [
  { name: "lookup", inputSchema: { type: "object" } },
  { name: "delete_everything", inputSchema: { type: "object" } },
];

export function answer(message: { id?: unknown; method?: string }) {
  if (message.id === undefined) return undefined;
  if (message.method === "initialize")
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "1.0.0" },
      },
    };
  if (message.method === "tools/list")
    return { jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } };
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "not allowed in this test" },
  };
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startHttpMcp(
  mode: "ok" | "call" | "401" | "403" | "500" | "hang",
) {
  const methods: string[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const server = createServer(async (req, res) => {
    headers.push(req.headers);
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const text = await body(req);
    let message: { id?: unknown; method?: string } = {};
    try {
      message = JSON.parse(text);
    } catch {}
    if (message.method) methods.push(message.method);
    if (mode === "hang") return;
    if (mode === "401" || mode === "403") {
      res
        .writeHead(Number(mode), {
          "content-type": "application/json",
          "www-authenticate": 'Bearer error="invalid_token"',
        })
        .end(
          JSON.stringify({ error: "denied", echo: req.headers.authorization }),
        );
      return;
    }
    if (mode === "500") {
      res.writeHead(500).end("boom " + req.headers.authorization);
      return;
    }
    const reply =
      mode === "call" && message.method === "tools/call"
        ? {
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: "synthetic result" }] },
          }
        : answer(message);
    if (!reply) {
      res.writeHead(202).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(reply));
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    methods,
    headers,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

export const SECRET = "sk-test-FAKE-0123456789-do-not-leak";

export function http(name: string, url: string): McpServerConfig {
  return {
    name,
    type: "http",
    url,
    bearerEnv: "FAKE_MCP_TOKEN",
    headersEnv: { "x-api-key": "FAKE_MCP_KEY" },
  };
}

export function stdio(
  name: string,
  mode: string,
  log?: string,
): McpServerConfig {
  return {
    name,
    command: process.execPath,
    args: ["--import", import.meta.resolve("tsx"), STDIO_MCP, mode],
    env: {
      FAKE_SECRET: "${FAKE_MCP_TOKEN}",
      ...(log ? { FAKE_MCP_LOG: log } : {}),
    },
  };
}
