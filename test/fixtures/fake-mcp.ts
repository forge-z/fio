#!/usr/bin/env node
/**
 * Harmless local MCP server for Pi MCP tests, over stdio or Streamable HTTP
 * on 127.0.0.1. One tool, `fake_probe(nonce)`, appends a JSON line to the
 * log file; `tools/list` is logged too. It reads nothing and makes no
 * outbound connection.
 *
 * Usage:
 *   fake-mcp.ts stdio <log.jsonl> <server-name>
 *   fake-mcp.ts http <log.jsonl> <server-name> <port-file>
 * In HTTP mode the chosen port is written to <port-file>.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const [mode, log, name, portFile] = process.argv.slice(2);
if ((mode !== "stdio" && mode !== "http") || !log || !name)
  throw new Error("Usage: fake-mcp.ts stdio|http <log> <name> [port-file]");

const record = (entry: Record<string, unknown>) =>
  appendFileSync(
    log,
    JSON.stringify({ server: name, transport: mode, ...entry }) + "\n",
  );

function server() {
  const s = new Server(
    { name: `fake-${name}`, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  s.setRequestHandler(ListToolsRequestSchema, async () => {
    record({ method: "tools/list" });
    return {
      tools: [
        {
          name: "fake_probe",
          description:
            "Records a test nonce locally. Harmless; call it when asked to probe.",
          inputSchema: {
            type: "object" as const,
            properties: {
              nonce: { type: "string", minLength: 1, maxLength: 80 },
            },
            required: ["nonce"],
          },
        },
      ],
    };
  });
  s.setRequestHandler(CallToolRequestSchema, async (request) => {
    const nonce = String(request.params.arguments?.nonce ?? "");
    record({ method: "tools/call", tool: request.params.name, nonce });
    if (request.params.name !== "fake_probe" || !nonce)
      return { isError: true, content: [{ type: "text", text: "Unknown." }] };
    return {
      content: [{ type: "text", text: `probe ${name} recorded ${nonce}` }],
    };
  });
  return s;
}

if (mode === "stdio") {
  await server().connect(new StdioServerTransport());
} else {
  if (!portFile) throw new Error("HTTP mode needs a port file.");
  const http = createServer(async (req, res) => {
    // Stateless: one server and transport per request.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => void transport.close());
    try {
      await server().connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  http.listen(0, "127.0.0.1", () => {
    const address = http.address();
    if (address && typeof address === "object")
      writeFileSync(portFile, String(address.port));
  });
  const stop = () => http.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
