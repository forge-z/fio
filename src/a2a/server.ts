import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { bridgeKey } from "../files/server.js";
import { A2aTool } from "./tool.js";

export function a2aServerSpec(
  script: string[],
  endpoint: string,
  key: string,
): acp.McpServerStdio {
  return {
    name: "fio-a2a",
    command: "/usr/bin/env",
    args: ["-i", process.execPath, ...script, endpoint, key],
    env: [],
  };
}

// Linux abstract Unix sockets disappear with the relay. The one-use login
// binds a single stdio bridge to this ACP session, keeping all peer tokens
// inside the relay process.
export async function startA2a(
  peerNames: readonly string[],
  script: string[],
  now: () => number = Date.now,
) {
  const tool = new A2aTool(peerNames, now);
  const endpoint = "fio-a2a-" + randomBytes(20).toString("hex");
  const login = bridgeKey();
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let prefix = Buffer.alloc(0);
    function authenticate(data: Buffer) {
      if (prefix.length + data.length > 32) return socket.destroy();
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < 32) return;
      if (!login.accept(prefix)) return socket.destroy();
      socket.off("data", authenticate);
      socket.setTimeout(0);
      listener.close();
      const server = new Server(
        { name: "fio-a2a", version: "0.1.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [tool.definition],
      }));
      server.setRequestHandler(
        CallToolRequestSchema,
        async ({ params }, { signal }) =>
          tool.call(params.name, params.arguments, signal),
      );
      server.onerror = () => socket.destroy();
      socket.once("close", () => {
        tool.close();
        void server.close();
      });
      void server
        .connect(
          new StdioServerTransport(socket, socket, {
            maxBufferSize: 256 * 1024,
          }),
        )
        .then(() => socket.write("1"))
        .catch(() => socket.destroy());
    }
    socket.on("data", authenticate);
  });
  listener.listen("\0" + endpoint);
  await once(listener, "listening");
  return {
    tool,
    spec: a2aServerSpec(script, endpoint, login.hex),
    close() {
      tool.close();
      if (listener.listening) listener.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
