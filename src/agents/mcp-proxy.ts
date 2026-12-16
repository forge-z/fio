import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import { addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mcpNetworkAddress, type LookupHost } from "../web/local.js";
import { SessionSetupError } from "./options.js";

const capability = "x-fio-mcp-key";
const maxPostBytes = 8 * 1024 * 1024;
type Route = {
  url: string;
  lookupHost?: LookupHost;
  privateHosts?: readonly string[];
  prepareAccess: (signal: AbortSignal) => Promise<() => string>;
};

// Node can hold the outbound headers until the first write. Have the JSON
// ready before checking the grant, with a deadline only on the upload.
async function readPost(req: IncomingMessage, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of addAbortSignal(deadline, req)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((size += bytes.length) > maxPostBytes)
      throw new Error("POST too large");
    chunks.push(bytes);
  }
  if (!size) throw new Error("Empty POST");
  return Buffer.concat(chunks, size);
}

/** One lazy loopback listener per agent. Only the current session's keys work. */
export class McpOauthProxy {
  private readonly routes = new Map<string, Route>();
  private readonly active = new Set<AbortController>();
  private server?: ReturnType<typeof createServer>;
  private host?: string;
  private closed = false;
  private paused = false;

  async register(name: string, route: Route) {
    if (!this.closed && !this.server) {
      const server = createServer((req, res) => void this.forward(req, res));
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (this.closed || !address || typeof address === "string")
          throw new Error();
        this.host = "127.0.0.1:" + address.port;
        this.server = server;
        server.unref();
      } catch {
        server.close();
        throw new SessionSetupError("Could not start the local MCP proxy.");
      }
    }
    if (this.closed) throw new SessionSetupError("MCP proxy closed.");
    const key = randomBytes(32).toString("hex");
    this.routes.set(key, route);
    return {
      name,
      type: "http" as const,
      url: `http://${this.host}/mcp`,
      headers: [{ name: capability, value: key }],
    };
  }

  resume() {
    this.paused = false;
  }

  cancel() {
    this.paused = true;
    for (const request of this.active) request.abort();
  }

  reset() {
    this.routes.clear();
    this.cancel();
    // The next session needs discovery before its first prompt.
    this.resume();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.reset();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async forward(req: IncomingMessage, res: ServerResponse) {
    const key = req.headers[capability];
    const route = typeof key === "string" && this.routes.get(key);
    const method = req.method;
    if (
      this.paused ||
      !route ||
      req.headers.host !== this.host ||
      req.url !== "/mcp" ||
      req.headers.origin !== undefined ||
      req.headers.authorization !== undefined ||
      req.headers["proxy-authorization"] !== undefined ||
      req.headers.cookie !== undefined ||
      (method !== "GET" && method !== "POST" && method !== "DELETE") ||
      (method !== "POST" &&
        (req.headers["transfer-encoding"] !== undefined ||
          Number(req.headers["content-length"] ?? 0) !== 0)) ||
      (method === "POST" &&
        !/^application\/json(?:\s*;|$)/i.test(
          req.headers["content-type"] ?? "",
        ))
    ) {
      res.writeHead(403, { connection: "close" }).end();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    this.active.add(controller);
    req.once("error", () => controller.abort());
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const headers = new Headers({ "accept-encoding": "identity" });
      for (const name of [
        "accept",
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
      ]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const body = method === "POST" ? await readPost(req, signal) : undefined;
      // Pin this connection before the final grant check. OAuth validation
      // alone cannot constrain the address chosen by a later DNS lookup.
      const url = new URL(route.url);
      const address = await mcpNetworkAddress(
        url,
        route.lookupHost,
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        route.privateHosts,
      );
      const readAccess = await route.prepareAccess(signal);
      signal.throwIfAborted();
      const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
        // No await between checking the latest grant and dispatch.
        headers.set("authorization", "Bearer " + readAccess());
        const outbound = request(
          url,
          {
            method,
            headers: Object.fromEntries(headers),
            signal,
            agent: false,
            lookup(_host, options, done) {
              const family = isIP(address);
              if (options.all) done(null, [{ address, family }]);
              else done(null, address, family);
            },
          },
          resolve,
        );
        outbound.on("error", reject);
        outbound.end(body);
      });
      const status = upstream.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        upstream.destroy();
        // Never expose a redirect, authentication challenge or echoed bearer.
        res.writeHead(status >= 400 && status <= 599 ? status : 502).end();
        return;
      }
      const encoding = upstream.headers["content-encoding"];
      if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
        upstream.destroy();
        res.writeHead(502).end();
        return;
      }
      for (const name of [
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
      ]) {
        const value = upstream.headers[name];
        if (typeof value === "string") res.setHeader(name, value);
      }
      res.writeHead(status);
      res.flushHeaders();
      await pipeline(upstream, res, { signal });
    } catch {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) res.writeHead(502).end();
    } finally {
      this.active.delete(controller);
    }
  }
}
