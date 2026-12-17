import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { BotConfig } from "./config.js";

const MAX_HOPS = 3;
const MAX_CALLS = 4;
const MAX_TEXT = 12_000;
export const TEAM_SERVER = "fio-team";

export interface TeamPeer {
  readonly botConfig: BotConfig;
  runTeamTask(
    task: string,
    path: readonly string[],
    signal: AbortSignal,
  ): Promise<string>;
}

const tool = {
  name: "team",
  description:
    "List available teammate bots (no arguments), or ask one to run a task by passing bot and task. Teammates have their own workspace, memory and harness.",
  inputSchema: {
    type: "object" as const,
    properties: {
      bot: { type: "string" },
      task: { type: "string", maxLength: MAX_TEXT },
    },
    additionalProperties: false,
  },
};

export class TeamTool {
  private turn?: {
    path: readonly string[];
    controller: AbortController;
    calls: number;
    busy: boolean;
  };

  constructor(
    private readonly bot: BotConfig,
    private readonly peers: () => readonly TeamPeer[],
  ) {}

  begin(path: readonly string[]) {
    this.end();
    this.turn = {
      path,
      controller: new AbortController(),
      calls: 0,
      busy: false,
    };
  }

  end() {
    this.turn?.controller.abort();
    this.turn = undefined;
  }

  async call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const turn = this.turn;
    const peers = () =>
      this.peers().filter(
        ({ botConfig }) =>
          botConfig.enabled &&
          botConfig.name !== this.bot.name &&
          this.bot.teams.some((tag) => botConfig.teams.includes(tag)),
      );
    const result = (text: string, isError = false) => ({
      content: [{ type: "text" as const, text }],
      ...(isError ? { isError } : {}),
    });
    const fail = (text: string) => result(text, true);
    if (!turn || signal.aborted)
      return fail("Team calls require an active turn.");
    if (
      name !== tool.name ||
      Object.keys(args).some((key) => key !== "bot" && key !== "task")
    )
      return fail("Use team with no arguments, or provide bot and task.");
    if (!Object.keys(args).length) {
      const names = peers()
        .map(({ botConfig }) => botConfig.name)
        .filter((name) => !turn.path.includes(name))
        .sort();
      return result(
        turn.path.length <= MAX_HOPS && names.length
          ? "Available teammates: " + names.join(", ")
          : "No teammates available for this turn.",
      );
    }
    const { bot, task } = args;
    if (
      typeof bot !== "string" ||
      typeof task !== "string" ||
      !task.trim() ||
      task.length > MAX_TEXT
    )
      return fail(
        "Provide a teammate name and a non-empty task of at most 12000 characters.",
      );
    const peer = peers().find(({ botConfig }) => botConfig.name === bot);
    if (!peer) return fail("No available teammate by that name.");
    if (turn.path.includes(bot)) return fail("Team call would create a loop.");
    if (turn.path.length > MAX_HOPS)
      return fail("Team call nesting limit reached.");
    if (turn.busy) return fail("A team call is already running in this turn.");
    if (turn.calls >= MAX_CALLS)
      return fail("Team call limit reached for this turn.");
    turn.calls++;
    turn.busy = true;
    const active = AbortSignal.any([signal, turn.controller.signal]);
    try {
      const reply = await peer.runTeamTask(
        task.trim(),
        [...turn.path, bot],
        active,
      );
      active.throwIfAborted();
      return result(reply.slice(0, MAX_TEXT));
    } catch {
      return fail(
        active.aborted
          ? "Team call cancelled."
          : "Teammate could not complete the task.",
      );
    } finally {
      turn.busy = false;
    }
  }
}

export async function startTeam(toolHandler: TeamTool, script: string[]) {
  const dir =
    process.platform === "win32"
      ? undefined
      : mkdtempSync(join(tmpdir(), "fio-team-"));
  const endpoint = dir
    ? join(dir, "mcp")
    : "\\\\.\\pipe\\fio-team-" + globalThis.crypto.randomUUID();
  const cleanupDir = () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
  let client: Socket | undefined;
  const listener = createServer((socket) => {
    if (client) return socket.destroy();
    client = socket;
    socket.on("error", () => socket.destroy());
    const server = new Server(
      { name: TEAM_SERVER, version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.onerror = () => socket.destroy();
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [tool],
    }));
    server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }, { signal }) =>
        toolHandler.call(params.name, params.arguments ?? {}, signal),
    );
    socket.once("close", () => {
      client = undefined;
      toolHandler.end();
      void server.close();
    });
    void server
      .connect(
        new StdioServerTransport(socket, socket, { maxBufferSize: 128 * 1024 }),
      )
      .catch(() => socket.destroy());
  });
  try {
    listener.listen(endpoint);
    await once(listener, "listening");
  } catch (error) {
    cleanupDir();
    throw error;
  }
  listener.on("error", () => client?.destroy());
  listener.once("close", cleanupDir);
  const spec: acp.McpServerStdio = {
    name: TEAM_SERVER,
    command: process.execPath,
    args: [...script, endpoint],
    env: [],
  };
  return {
    spec,
    tool: toolHandler,
    close() {
      toolHandler.end();
      client?.destroy();
      if (listener.listening) listener.close();
    },
  };
}
