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
import { FileTool } from "./tool.js";
import { ensureScope } from "./workspace.js";

export function bridgeKey() {
  const key = randomBytes(32);
  let used = false;
  return {
    hex: key.toString("hex"),
    accept(bytes: Buffer) {
      if (used || bytes.length !== key.length || !timingSafeEqual(bytes, key))
        return false;
      used = true;
      return true;
    },
  };
}

export function fileServerSpec(
  script: string[],
  endpoint: string,
  key: string,
): acp.McpServerStdio {
  return {
    name: "fio-files",
    command: "/usr/bin/env",
    args: ["-i", process.execPath, ...script, endpoint, key],
    env: [],
  };
}

// Linux abstract Unix sockets disappear with the relay. The one-use login
// binds a single stdio bridge to this ACP session, without filesystem state.
export async function startFiles(
  scope: string,
  script: string[],
  now: () => number,
) {
  ensureScope(scope);
  const tool = new FileTool(scope, now);
  const endpoint = "fio-files-" + randomBytes(20).toString("hex");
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
        { name: "fio-files", version: "0.1.0" },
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
            maxBufferSize: 16 * 1024,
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
    scope,
    spec: fileServerSpec(script, endpoint, login.hex),
    close() {
      tool.close();
      if (listener.listening) listener.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
