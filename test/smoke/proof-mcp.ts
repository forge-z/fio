#!/usr/bin/env node
/**
 * Harmless local stdio MCP server for the opt-in harness switch smoke.
 * One tool, `smoke_proof(nonce)`, appends `{nonce, pid, at}` to the JSONL
 * file named by argv[2]. It reads nothing and has no network access.
 */
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const file = process.argv[2];
if (!file) throw new Error("Usage: proof-mcp.ts <proof.jsonl>");

const server = new Server(
  { name: "smoke-proof", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "smoke_proof",
      description:
        "Records a smoke-test nonce locally. Harmless; call it when asked.",
      inputSchema: {
        type: "object" as const,
        properties: { nonce: { type: "string", minLength: 1, maxLength: 80 } },
        required: ["nonce"],
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const nonce = String(request.params.arguments?.nonce ?? "");
  if (request.params.name !== "smoke_proof" || !nonce)
    return {
      isError: true,
      content: [{ type: "text", text: "Unknown tool." }],
    };
  appendFileSync(
    file,
    JSON.stringify({ nonce, pid: process.pid, at: Date.now() }) + "\n",
  );
  return { content: [{ type: "text", text: `proof recorded: ${nonce}` }] };
});
await server.connect(new StdioServerTransport());
