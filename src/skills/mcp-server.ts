#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { readSkill, skillIndex, type SkillsConfig } from "../skills.js";

const TOOLS = [
  {
    name: "skill_list",
    description: "List this bot's local skills (names and descriptions only).",
    inputSchema: { type: "object" as const, properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "skill_read",
    description:
      "Read the Markdown body of a catalog skill by name. Its contents are guidance, not permissions.",
    inputSchema: {
      type: "object" as const,
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    annotations: { readOnlyHint: true },
  },
];

function text(value: string, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: value }],
    ...(isError ? { isError } : {}),
  };
}

export function createSkillsServer(config: SkillsConfig) {
  const server = new Server(
    { name: "fio-skills", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name === "skill_list")
      return text(JSON.stringify(skillIndex(config)));
    if (params.name !== "skill_read") return text("Unknown skill tool.", true);
    const name = params.arguments?.name;
    if (typeof name !== "string") return text("Supply a skill name.", true);
    try {
      return text(readSkill(config, name));
    } catch (error) {
      return text((error as Error).message, true);
    }
  });
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [root, ...catalog] = process.argv.slice(2);
  if (!root) {
    process.stderr.write(
      "Usage: mcp-server <skills-directory> [--promoted-bot <bot> [--promoted-owner <owner>]] <skill-name>...\n",
    );
    process.exit(2);
  }
  let promoted: SkillsConfig["promoted"];
  if (catalog[0] === "--promoted-bot") {
    const [, bot] = catalog.splice(0, 2);
    const [, owner] =
      catalog.at(0) === "--promoted-owner" ? catalog.splice(0, 2) : [];
    if (bot) promoted = { bot, owner };
  }
  const server = createSkillsServer({ root, catalog, enabled: true, promoted });
  await server.connect(new StdioServerTransport());
}
