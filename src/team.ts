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
import type { ChannelId } from "./channels/channel.js";
import type { BotConfig } from "./config.js";
import type { Store, TeamTaskRow } from "./store.js";
import { MAX_HOPS, sameOrigin, teamOwner } from "./team-delivery.js";

const MAX_CALLS = 4;
const MAX_OPEN_TASKS = 16;
export const MAX_TEAM_TEXT = 12_000;
export const TEAM_SERVER = "fio-team";

export interface TeamOrigin {
  bot: string;
  chatId: string;
  threadId?: number;
  channel: ChannelId;
  senders: readonly string[];
  sessionRowId: number;
  scope: string;
}

export interface TeamTaskRequest {
  id: number;
  task: string;
  parentTaskId?: number;
  path: readonly string[];
  origin: TeamOrigin;
}

export interface TeamPeer {
  readonly botConfig: BotConfig;
  startTeamTask(request: TeamTaskRequest): boolean;
  cancelTeamTask(id: number): void;
  acceptsTeamOrigin(origin: TeamOrigin): boolean;
  flush(): Promise<void>;
}

export function cancelTeamTaskTree(
  store: Store,
  peers: readonly TeamPeer[],
  taskId: number,
  now: number,
) {
  const cancelled: number[] = [];
  const visit = (id: number) => {
    const row = store.getTeamTask(id);
    if (!row) return;
    if (store.cancelTeamTask(id, now)) cancelled.push(id);
    peers
      .find(({ botConfig }) => botConfig.name === row.target_bot)
      ?.cancelTeamTask(id);
    for (const child of store.openChildTeamTasks(id)) visit(child.id);
  };
  visit(taskId);
  return cancelled;
}

const tool = {
  name: "team",
  description:
    "Delegate work asynchronously to teammate bots sharing a team tag, check task status, or cancel an open task. No arguments (or action='list') lists available teammates and open tasks. Passing bot and task (or action='delegate') starts a background task and returns its ID immediately; direct results are delivered to the requesting chat. Inside a delegated task use status for your own sub-tasks; they are not forwarded. Pass action='status' or action='cancel' with task_id to inspect or cancel a task.",
  inputSchema: {
    type: "object" as const,
    properties: {
      action: {
        type: "string",
        enum: ["list", "delegate", "status", "cancel"],
      },
      bot: { type: "string" },
      task: { type: "string", maxLength: MAX_TEAM_TEXT },
      task_id: { type: "integer", minimum: 1 },
    },
    additionalProperties: false,
  },
};

const ALLOWED_KEYS = new Set(["action", "bot", "task", "task_id"]);

export class TeamTool {
  private turn?: {
    path: readonly string[];
    origin: TeamOrigin;
    parentTaskId?: number;
    calls: number;
  };

  constructor(
    private readonly bot: BotConfig,
    private readonly store: Store,
    private readonly peers: () => readonly TeamPeer[],
    private readonly now: () => number = Date.now,
  ) {}

  begin(path: readonly string[], origin: TeamOrigin, parentTaskId?: number) {
    this.turn = {
      path,
      origin,
      parentTaskId,
      calls: 0,
    };
  }

  end() {
    this.turn = undefined;
  }

  async call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const turn = this.turn;

    const result = (text: string, isError = false) => ({
      content: [{ type: "text" as const, text }],
      ...(isError ? { isError } : {}),
    });
    const fail = (text: string) => result(text, true);
    if (!turn || signal.aborted)
      return fail("Team calls require an active turn.");
    if (
      name !== tool.name ||
      Object.keys(args).some((key) => !ALLOWED_KEYS.has(key))
    )
      return fail(
        "Use team with no arguments, bot and task, or action ('list', 'delegate', 'status', 'cancel').",
      );

    const allPeers = this.peers();
    const teammates = allPeers.filter(
      ({ botConfig }) =>
        botConfig.enabled &&
        botConfig.name !== this.bot.name &&
        this.bot.teams.some((tag) => botConfig.teams.includes(tag)),
    );
    if (turn.parentTaskId === undefined) {
      const owner = allPeers.find((p) => p.botConfig.name === turn.origin.bot);
      if (
        !owner?.acceptsTeamOrigin(turn.origin) ||
        turn.path.length !== 1 ||
        turn.path[0] !== this.bot.name ||
        turn.origin.bot !== this.bot.name
      )
        return fail("Team origin no longer active.");
    } else {
      const parent = this.store.getTeamTask(turn.parentTaskId);
      if (
        !parent ||
        !teamOwner(
          this.store,
          allPeers,
          {
            id: parent.id,
            task: parent.task,
            path: turn.path,
            origin: turn.origin,
            parentTaskId: parent.parent_task_id ?? undefined,
          },
          this.bot.name,
        )
      )
        return fail("Team task no longer active.");
    }
    const visible = (row: TeamTaskRow) =>
      sameOrigin(row, turn.origin) &&
      row.requester_bot === this.bot.name &&
      row.parent_task_id === (turn.parentTaskId ?? null) &&
      row.path === JSON.stringify([...turn.path, row.target_bot]) &&
      teammates.some((p) => p.botConfig.name === row.target_bot);

    const action =
      typeof args.action === "string"
        ? args.action
        : !Object.keys(args).length
          ? "list"
          : "bot" in args || "task" in args
            ? "delegate"
            : "task_id" in args
              ? "status"
              : undefined;

    if (action === "list") {
      if ("bot" in args || "task" in args || "task_id" in args)
        return fail("list takes no extra arguments.");
      const names = teammates
        .map(({ botConfig }) => botConfig.name)
        .filter((name) => !turn.path.includes(name))
        .sort();
      const lines = [
        turn.path.length <= MAX_HOPS && names.length
          ? "Available teammates: " + names.join(", ")
          : "No teammates available for this turn.",
      ];
      const open = this.store
        .listTeamTasks(
          turn.origin.bot,
          turn.origin.chatId,
          turn.origin.threadId,
          "open",
        )
        .filter(visible);
      if (open.length)
        lines.push(
          "Open tasks: " +
            open.map((row) => `#${row.id} -> ${row.target_bot}`).join(", "),
        );
      return result(lines.join("\n"));
    }

    if (action === "status" || action === "cancel") {
      if ("bot" in args || "task" in args)
        return fail(`${action} only accepts task_id.`);
      const id = args.task_id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
        return fail("Provide a valid positive integer task_id.");
      const row = this.store.getTeamTask(id);
      if (!row || !visible(row))
        return fail("No team task found with that ID for this conversation.");
      if (action === "status") {
        if (row.state === "done")
          return result(
            `Task #${row.id} (${row.target_bot}): done.\n\n${row.result ?? ""}`,
          );
        if (row.state === "failed")
          return result(
            `Task #${row.id} (${row.target_bot}): failed.${row.error ? " " + row.error : ""}`,
          );
        return result(`Task #${row.id} (${row.target_bot}): ${row.state}.`);
      }
      if (row.state !== "open")
        return result(
          `Task #${row.id} (${row.target_bot}) is already ${row.state}.`,
        );
      cancelTeamTaskTree(this.store, allPeers, row.id, this.now());
      return result(`Cancelled task #${row.id} for ${row.target_bot}.`);
    }

    if (action !== "delegate")
      return fail(
        "Unknown team action. Use 'list', 'delegate', 'status', or 'cancel'.",
      );

    if ("task_id" in args)
      return fail("delegate takes bot and task, not task_id.");
    const { bot, task } = args;
    if (
      typeof bot !== "string" ||
      typeof task !== "string" ||
      !task.trim() ||
      task.length > MAX_TEAM_TEXT
    )
      return fail(
        "Provide a teammate name and a non-empty task of at most 12000 characters.",
      );
    const peer = teammates.find(({ botConfig }) => botConfig.name === bot);
    if (!peer) return fail("No available teammate by that name.");
    if (turn.path.includes(bot)) return fail("Team call would create a loop.");
    if (turn.path.length > MAX_HOPS)
      return fail("Team call nesting limit reached.");
    if (turn.calls >= MAX_CALLS)
      return fail("Team call limit reached for this turn.");
    const open = this.store.listTeamTasks(
      turn.origin.bot,
      turn.origin.chatId,
      turn.origin.threadId,
      "open",
    );
    if (open.length >= MAX_OPEN_TASKS)
      return fail("Too many open team tasks for this conversation.");

    const path = [...turn.path, bot];
    const row = this.store.createTeamTask({
      originBot: turn.origin.bot,
      requesterBot: this.bot.name,
      chatId: turn.origin.chatId,
      threadId: turn.origin.threadId,
      channel: turn.origin.channel,
      senders: turn.origin.senders,
      sessionRowId: turn.origin.sessionRowId,
      scope: turn.origin.scope,
      targetBot: bot,
      task: task.trim(),
      path,
      parentTaskId: turn.parentTaskId,
      now: this.now(),
    });
    const started = peer.startTeamTask({
      id: row.id,
      task: row.task,
      parentTaskId: turn.parentTaskId,
      path,
      origin: turn.origin,
    });
    if (!started) {
      this.store.completeTeamTask(
        row.id,
        "failed",
        { error: "Teammate is unavailable." },
        this.now(),
      );
      return fail("Teammate is unavailable.");
    }
    turn.calls++;
    return result(
      `Delegated task #${row.id} to ${bot} (open). ` +
        (turn.parentTaskId === undefined
          ? "The result will be delivered to this conversation when it finishes."
          : "Use status for the result. It will not be forwarded to the original chat."),
    );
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
