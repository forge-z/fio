import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { loadWeb } from "./config.js";
import { createWebTools } from "./tools.js";

type Requests = Parameters<typeof createWebTools>[2];

export function createWebServer(
  settings: ReturnType<typeof loadWeb>,
  requests?: Requests,
) {
  const web = createWebTools(settings, settings.keys, requests);
  const server = new Server(
    { name: "fio-web", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: web.tools,
  }));
  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params }, { signal }) => {
      try {
        return await web.call(params.name, params.arguments, signal);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Web request failed." }],
        };
      }
    },
  );
  return server;
}

// Keep credentials in Fio. Each ACP stdio bridge gets an independent MCP session
// over a local socket, accessible only inside the private temporary directory.
export async function startWeb(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  requests?: Requests,
) {
  const settings = loadWeb(dataDir, env);
  if (!settings.search.length && !settings.extract.length) return;
  if (process.platform === "win32")
    throw new Error("fio-web requires Unix sockets.");
  const dir = mkdtempSync(resolve(tmpdir(), "fio-web-"));
  const path = join(dir, "mcp.sock");
  const clients = new Set<Socket>();
  const listener = createServer((socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    const server = createWebServer(settings, requests);
    const transport = new StdioServerTransport(socket, socket, {
      maxBufferSize: 64 * 1024,
    });
    server.onerror = () => socket.destroy();
    socket.once("close", () => {
      clients.delete(socket);
      void server.close();
    });
    void server.connect(transport).catch(() => socket.destroy());
  });
  function close() {
    for (const socket of clients) socket.destroy();
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    if (Buffer.byteLength(path) > 100)
      throw new Error("Temporary directory path too long.");
    listener.listen(path);
    await once(listener, "listening");
    return { path, close };
  } catch (error) {
    close();
    throw error;
  }
}
