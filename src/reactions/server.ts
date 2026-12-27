import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { isEmoji } from "../channels/reactions.js";

import { askTool, type questionCard } from "./ask.js";
const name = "fio-reactions";
const definition = {
  name: "react",
  description:
    'Send one native emoji reaction to the current inbound message. For a short acknowledgement (e.g. "ok", "sim", "entendi"), react without writing any text. If a text reply is needed as well, call react before writing it.',
  inputSchema: {
    type: "object" as const,
    properties: {
      emoji: { type: "string", description: "One emoji, e.g. 👍" },
    },
    required: ["emoji"],
    additionalProperties: false,
  },
};

export async function startReactions(
  script: string[],
  options?: { requireNonEmptyReply?: boolean; ask?: boolean },
) {
  const tool = options?.requireNonEmptyReply
    ? {
        ...definition,
        description:
          'Send one native emoji reaction to the current inbound message. For a short acknowledgement (e.g. "ok", "sim", "entendi"), react and reply with only "ok" (fio suppresses it after sending the reaction). If a text reply is needed as well, call react before writing it.',
      }
    : definition;
  const key = randomBytes(32);
  let send: ((emoji: string) => Promise<boolean>) | undefined;
  let card: ReturnType<typeof questionCard> | undefined;
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let prefix = Buffer.alloc(0);
    function authenticate(data: Buffer) {
      if (prefix.length + data.length > key.length) return socket.destroy();
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < key.length) return;
      if (!timingSafeEqual(prefix, key)) return socket.destroy();
      socket.off("data", authenticate);
      socket.setTimeout(0);
      const server = new Server(
        { name, version: "0.1.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: options?.ask ? [tool, askTool] : [tool],
      }));
      server.setRequestHandler(
        CallToolRequestSchema,
        async ({ params }, { signal }) => {
          const error = (text: string) => ({
            isError: true,
            content: [{ type: "text" as const, text }],
          });
          const args = params.arguments;
          if (options?.ask && params.name === askTool.name) {
            const answer = await card?.ask(args ?? {}, signal);
            return answer
              ? { content: [{ type: "text" as const, text: answer }] }
              : error("No eligible turn or invalid clarification.");
          }
          const emoji = args?.emoji;
          if (
            params.name !== definition.name ||
            typeof emoji !== "string" ||
            !isEmoji(emoji) ||
            Object.keys(args ?? {}).length !== 1
          )
            return error("Provide exactly one emoji.");
          if (!send || signal.aborted)
            return error("There is no active message to react to.");
          const sent = await send(emoji);
          return sent
            ? { content: [{ type: "text" as const, text: "Reaction sent." }] }
            : error("Reaction not sent.");
        },
      );
      server.onerror = () => socket.destroy();
      socket.once("close", () => void server.close());
      void server
        .connect(
          new StdioServerTransport(socket, socket, {
            maxBufferSize: 16 * 1024,
          }),
        )
        .then(() => socket.write("1"))
        .catch(() => socket.destroy());
    }
    socket.on("data", authenticate);
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  listener.on("error", () => {});
  const address = listener.address();
  if (!address || typeof address === "string")
    throw new Error("Reaction bridge not listening.");
  const spec: acp.McpServerStdio = {
    name,
    command: process.execPath,
    args: [...script, String(address.port)],
    env: [{ name: "FIO_REACTION_BRIDGE_KEY", value: key.toString("hex") }],
  };
  return {
    spec,
    question(next: ReturnType<typeof questionCard>) {
      if (!options?.ask || card) return;
      card = next;
      return next.turn;
    },
    pick(message: Parameters<ReturnType<typeof questionCard>["pick"]>[0]) {
      card?.pick(message);
    },
    begin(handler: typeof send) {
      send = handler;
    },
    end() {
      card?.cancel();
      card = undefined;
      send = undefined;
    },
    close() {
      card?.cancel();
      card = undefined;
      send = undefined;
      if (listener.listening) listener.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
