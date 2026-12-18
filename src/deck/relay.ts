import { hash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as http } from "node:http";
import { createServer as https, type ServerOptions } from "node:https";
import { WebSocket, WebSocketServer } from "ws";
import {
  DECK_PATH,
  FRAME_LIMIT,
  parseFrame,
  record,
  replyId,
  SECRET,
  SERVER_ID,
} from "./protocol.js";

const MAX_CONNECTIONS = 256;
const MAX_DEVICES = 32;

type Client = {
  socket: WebSocket;
  serverId?: string;
  ready: boolean;
  timer: NodeJS.Timeout;
};

function limited(burst: number, perSecond: number) {
  let available = burst;
  let last = performance.now();
  return () => {
    const now = performance.now();
    available = Math.min(burst, available + ((now - last) * perSecond) / 1000);
    last = now;
    if (available < 1) return false;
    available--;
    return true;
  };
}

function send(socket: WebSocket, frame: unknown) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  const text = JSON.stringify(frame);
  if (
    socket.bufferedAmount > FRAME_LIMIT ||
    Buffer.byteLength(text) > FRAME_LIMIT
  ) {
    socket.close(1009, "Frame or buffer limit");
    return false;
  }
  socket.send(text);
  return true;
}

function health(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
) {
  res.writeHead(req.method === "GET" && req.url === "/healthz" ? 200 : 404);
  res.end();
}

export function createDeckRelay(
  credentials: ReadonlyMap<string, string>,
  tls?: ServerOptions,
) {
  const server = tls ? https(tls, health) : http(health);
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: FRAME_LIMIT,
    perMessageDeflate: false,
  });
  const keys = new Map(
    [...credentials].map(([id, key]) => [id, hash("sha256", key, "buffer")]),
  );
  const servers = new Map<string, WebSocket>();
  const clients = new Map<string, Client>();
  const pairingLimits = new Map(
    [...keys.keys()].map((id) => [id, limited(12, 0.5)]),
  );
  const alive = new WeakSet<WebSocket>();
  const watchdog = setInterval(() => {
    for (const socket of sockets.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) socket.ping();
    }
  }, 25_000);
  watchdog.unref();

  function serverFrames(socket: WebSocket, serverId: string) {
    servers.set(serverId, socket);
    socket.on("message", (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const frame = !binary && parseFrame(data.toString());
      const client =
        frame &&
        typeof frame.clientId === "string" &&
        clients.get(frame.clientId);
      if (
        !frame ||
        !client ||
        client.serverId !== serverId ||
        !record(frame.payload)
      )
        return;
      if (frame.type === "ready" && !client.ready) {
        client.ready = true;
        clearTimeout(client.timer);
      } else if (frame.type !== "reply" && frame.type !== "deny") return;
      if (!client.ready && frame.type !== "deny") return;
      send(client.socket, frame.payload);
      if (frame.type === "deny")
        client.socket.close(1008, "Authentication failed");
    });
    socket.on("close", () => {
      servers.delete(serverId);
      for (const client of clients.values())
        if (client.serverId === serverId)
          client.socket.close(1013, "Fio unavailable");
    });
  }

  function clientFrames(socket: WebSocket) {
    const clientId = randomUUID();
    const client: Client = {
      socket,
      ready: false,
      timer: setTimeout(
        () => socket.close(1008, "Session authentication timed out"),
        8000,
      ),
    };
    clients.set(clientId, client);
    socket.on("message", (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const frame = !binary && parseFrame(data.toString());
      if (!frame) return socket.close(1008, "Invalid frame");
      if (!client.serverId) {
        if (
          (frame.method !== "session.open" &&
            frame.method !== "session.pair") ||
          !record(frame.params) ||
          typeof frame.params.serverId !== "string"
        )
          return socket.close(1008, "Authenticate first");
        const serverId = frame.params.serverId;
        const fio = servers.get(serverId);
        if (
          !fio ||
          !pairingLimits.get(serverId)?.() ||
          [...clients.values()].filter((other) => other.serverId === serverId)
            .length >= MAX_DEVICES
        ) {
          send(socket, {
            jsonrpc: "2.0",
            id: replyId(frame.id),
            error: {
              code: -32003,
              message: "Server unavailable or connection limit reached",
            },
          });
          return socket.close(
            1013,
            "Server unavailable or connection limit reached",
          );
        }
        client.serverId = serverId;
        send(fio, { type: "hello", clientId, payload: frame });
      } else if (client.ready) {
        const fio = servers.get(client.serverId);
        if (!fio || !send(fio, { type: "rpc", clientId, payload: frame }))
          socket.close(1013, "Fio unavailable");
      } else socket.close(1008, "Wait for authentication");
    });
    socket.on("close", () => {
      clearTimeout(client.timer);
      clients.delete(clientId);
      const fio = client.serverId && servers.get(client.serverId);
      if (fio) send(fio, { type: "leave", clientId });
    });
  }

  server.on("upgrade", (req, socket, head) => {
    const id = req.headers["x-fio-server-id"];
    const authorization = req.headers.authorization;
    let status: string | undefined;
    if (req.url !== DECK_PATH) status = "404 Not Found";
    else if (sockets.clients.size >= MAX_CONNECTIONS)
      status = "503 Service Unavailable";
    else if (id !== undefined || authorization !== undefined) {
      const key = typeof id === "string" && keys.get(id);
      const token =
        authorization?.startsWith("Bearer ") && authorization.slice(7);
      if (
        !key ||
        !token ||
        !SECRET.test(token) ||
        !timingSafeEqual(key, hash("sha256", token, "buffer"))
      )
        status = "401 Unauthorized";
      else if (servers.has(id as string)) status = "409 Conflict";
    }
    if (status) {
      socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const fio = typeof id === "string";
      const count = limited(fio ? 512 : 25, fio ? 256 : 10);
      const bytes = limited(
        fio ? 8 * FRAME_LIMIT : 4 * 32768,
        fio ? 4 * FRAME_LIMIT : 32768,
      );
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => alive.add(ws));
      alive.add(ws);
      ws.prependListener("message", (data, binary) => {
        const size = Array.isArray(data)
          ? data.reduce((sum, item) => sum + item.length, 0)
          : data.byteLength;
        if (binary || (!fio && size > 32768) || !count() || !bytes())
          ws.close(1008, "Frame or rate limit");
      });
      if (fio) serverFrames(ws, id);
      else clientFrames(ws);
    });
  });
  return {
    server,
    close: () => {
      clearInterval(watchdog);
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function relayCredentials(env: NodeJS.ProcessEnv) {
  const encoded = env.DECK_SERVERS_B64;
  const source = encoded
    ? parseFrame(Buffer.from(encoded, "base64").toString())
    : { [env.DECK_SERVER_ID || "fio"]: env.DECK_SERVER_CREDENTIAL };
  if (!source || !Object.keys(source).length)
    throw new Error("Configure at least one Deck server credential.");
  const result = new Map<string, string>();
  for (const [id, key] of Object.entries(source)) {
    if (!SERVER_ID.test(id) || typeof key !== "string" || !SECRET.test(key))
      throw new Error(
        "Invalid Deck server ID or credential (expected 32–128 base64url characters).",
      );
    result.set(id, key);
  }
  return result;
}
