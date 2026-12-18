import { join } from "node:path";
import { WebSocket } from "ws";
import { DeckChannel, type DeckBot } from "./channel.js";
import {
  FRAME_LIMIT,
  INPUT_LIMIT,
  PAIR_CODE,
  SECRET,
  parseFrame,
  record,
  replyId,
  validId,
} from "./protocol.js";
import {
  DeckState,
  readDeckSettings,
  writeDeckFile,
  type DeckSettings,
  type DeckStatus,
} from "./state.js";

type Bot = { id: string; channel: DeckChannel; relay: DeckBot };
type Client = { token: string };

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const unauthorized = () =>
  new RpcError(-32001, "Invalid or revoked credential");
const badParams = () => new RpcError(-32602, "Invalid params");
const notFound = () => new RpcError(-32004, "Bot or chat unavailable");

function cursor(value: unknown, fallback: number) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw badParams();
  return value;
}

export class DeckConnector {
  private readonly clients = new Map<string, Client>();
  private readonly bots = new Map<string, Bot>();
  private readonly state: DeckState;
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private settings?: DeckSettings;
  private status?: DeckStatus;
  private retryAt = 0;
  private retryDelay = 1000;

  constructor(private readonly dir: string) {
    this.state = new DeckState(dir);
    try {
      this.state.recover();
    } catch (error) {
      this.state.close();
      throw error;
    }
  }

  channel() {
    return new DeckChannel(this.state, (method, params) =>
      this.broadcast(method, params),
    );
  }

  register(id: string, relay: DeckBot, channel: DeckChannel) {
    this.bots.set(id, { id, relay, channel });
  }

  start() {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 1000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.disconnect();
    this.publish("not running");
  }

  close() {
    this.stop();
    this.state.close();
  }

  clearBots() {
    this.bots.clear();
  }

  private publish(status: string, lastError?: string) {
    if (this.status?.status === status && this.status?.lastError === lastError)
      return;
    this.status = { status, lastError };
    try {
      writeDeckFile(join(this.dir, "deck-status.json"), {
        pid: process.pid,
        ...this.status,
      });
    } catch {
      // Status is diagnostic; keep the other gateways running.
    }
  }

  private disconnect() {
    const socket = this.socket;
    this.socket = undefined;
    this.clients.clear();
    socket?.terminate();
  }

  private refresh() {
    let settings: DeckSettings | undefined;
    try {
      settings = readDeckSettings(this.dir);
    } catch {
      this.disconnect();
      this.settings = undefined;
      this.publish(
        "configuration error",
        "Deck settings are unreadable or invalid.",
      );
      return;
    }
    if (
      settings?.url !== this.settings?.url ||
      settings?.serverId !== this.settings?.serverId ||
      settings?.credential !== this.settings?.credential ||
      settings?.enabled !== this.settings?.enabled
    ) {
      this.disconnect();
      this.retryAt = 0;
      this.retryDelay = 1000;
    }
    this.settings = settings;
    if (!settings?.enabled) {
      this.publish("disabled");
      return;
    }
    const socket = this.socket;
    if (socket) {
      for (const id of this.clients.keys()) {
        try {
          this.activeDevice(socket, settings.serverId, id);
        } catch {
          // A storage error is not a revocation.
        }
      }
    } else if (Date.now() >= this.retryAt) this.connect(settings);
  }

  private connect(settings: DeckSettings) {
    this.publish("connecting", this.status?.lastError);
    const socket = new WebSocket(settings.url, {
      headers: {
        "X-Fio-Server-Id": settings.serverId,
        Authorization: `Bearer ${settings.credential}`,
      },
      handshakeTimeout: 8000,
      maxPayload: FRAME_LIMIT,
      perMessageDeflate: false,
    });
    this.socket = socket;
    let cause: string | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const pulse = () => {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => {
        cause = "Relay heartbeat timed out.";
        socket.terminate();
      }, 55_000);
      heartbeat.unref();
    };
    socket.on("open", () => {
      if (socket !== this.socket) return;
      this.retryDelay = 1000;
      this.publish("connected");
      pulse();
    });
    socket.on("ping", pulse);
    socket.on("unexpected-response", (_req, response) => {
      cause =
        response.statusCode === 401
          ? "Relay rejected the server ID or credential."
          : response.statusCode === 409
            ? "Another connector is already using this server ID."
            : `Relay returned HTTP ${response.statusCode ?? "error"} instead of upgrading to WebSocket.`;
      response.destroy();
      socket.terminate();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      cause ??=
        error.code === "ENOTFOUND"
          ? "Relay hostname did not resolve."
          : error.code === "ECONNREFUSED"
            ? "Relay refused the connection."
            : error.code?.includes("CERT") || error.code?.includes("VERIFY")
              ? "Relay TLS certificate could not be verified."
              : "Relay connection or TLS handshake failed.";
    });
    socket.on("close", (code) => {
      clearTimeout(heartbeat);
      if (socket !== this.socket) return;
      this.disconnect();
      this.retryAt = Date.now() + this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
      this.publish(
        "disconnected",
        cause ?? `Relay connection closed (WebSocket ${code}).`,
      );
    });
    socket.on("message", (data, binary) => {
      if (socket !== this.socket || binary) return;
      const frame = parseFrame(data.toString());
      if (frame && validId(frame.clientId))
        void this.handle(
          settings.serverId,
          socket,
          frame.type,
          frame.clientId,
          frame.payload,
        );
    });
  }

  private send(
    socket: WebSocket,
    clientId: string,
    type: string,
    payload: object,
  ) {
    if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify({ clientId, type, payload });
    if (
      socket.bufferedAmount > FRAME_LIMIT ||
      Buffer.byteLength(text) > FRAME_LIMIT
    ) {
      socket.terminate();
      return;
    }
    socket.send(text);
  }

  private activeDevice(
    socket: WebSocket,
    serverId: string,
    clientId: string,
    id: ReturnType<typeof replyId> = null,
  ) {
    const client = this.clients.get(clientId);
    if (!client) return;
    const device = this.state.device(serverId, client.token);
    if (device) return { device, token: client.token };
    this.clients.delete(clientId);
    const { code, message } = unauthorized();
    this.send(socket, clientId, "deny", {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }

  private broadcast(method: string, params: object) {
    const socket = this.socket;
    const serverId = this.settings?.serverId;
    if (!socket || !serverId) return;
    for (const id of this.clients.keys()) {
      try {
        if (this.activeDevice(socket, serverId, id))
          this.send(socket, id, "reply", { jsonrpc: "2.0", method, params });
      } catch {
        // No device can receive an event without a fresh authorization check.
      }
    }
  }

  private async handle(
    serverId: string,
    socket: WebSocket,
    type: unknown,
    clientId: string,
    request: unknown,
  ) {
    if (type === "leave") {
      this.clients.delete(clientId);
      return;
    }
    if ((type !== "hello" && type !== "rpc") || !record(request)) return;
    const id = replyId(request.id);
    try {
      if (
        request.jsonrpc !== "2.0" ||
        id === null ||
        typeof request.method !== "string"
      )
        throw new RpcError(-32600, "Invalid request");
      if (request.params !== undefined && !record(request.params))
        throw badParams();
      const params = request.params ?? {};
      if (type === "hello") {
        if (params.serverId !== serverId) throw unauthorized();
        if (request.method === "session.pair") {
          if (
            typeof params.code !== "string" ||
            !PAIR_CODE.test(params.code) ||
            typeof params.label !== "string" ||
            !params.label.trim() ||
            params.label.length > 64 ||
            /[\p{C}]/u.test(params.label)
          )
            throw badParams();
          const paired = this.state.pair(
            serverId,
            params.code,
            params.label.trim(),
          );
          if (!paired)
            throw new RpcError(-32002, "Invalid, used or expired pairing code");
          this.clients.set(clientId, { token: paired.token });
          this.send(socket, clientId, "ready", {
            jsonrpc: "2.0",
            id,
            result: paired,
          });
        } else if (request.method === "session.open") {
          const token = params.token;
          if (typeof token !== "string" || !SECRET.test(token))
            throw unauthorized();
          const device = this.state.device(serverId, token);
          if (!device) throw unauthorized();
          this.clients.set(clientId, { token });
          this.send(socket, clientId, "ready", {
            jsonrpc: "2.0",
            id,
            result: { device },
          });
        } else throw unauthorized();
        return;
      }
      const active = this.activeDevice(socket, serverId, clientId, id);
      if (!active) return;
      if (params.token !== active.token) throw unauthorized();
      const result = await this.rpc(request.method, params, active.device.id);
      if (this.activeDevice(socket, serverId, clientId, id))
        this.send(socket, clientId, "reply", { jsonrpc: "2.0", id, result });
    } catch (error) {
      const problem =
        error instanceof RpcError
          ? error
          : new RpcError(-32603, "Deck operation failed");
      this.send(socket, clientId, type === "hello" ? "deny" : "reply", {
        jsonrpc: "2.0",
        id,
        error: { code: problem.code, message: problem.message },
      });
    }
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    deviceId: string,
  ) {
    if (method === "bots.list")
      return {
        items: [...this.bots.keys()].map((id) => ({
          id,
          name: id,
          label: id,
          status: "online",
        })),
      };
    if (method === "chats.create") {
      if (!validId(params.botId)) throw badParams();
      if (!this.bots.has(params.botId)) throw notFound();
      return { chat: this.state.create(params.botId) };
    }
    if (method === "chats.list") {
      const botId = params.botId;
      if (botId !== undefined && !validId(botId)) throw badParams();
      return this.state.chats(
        [...this.bots.keys()],
        botId,
        cursor(params.cursor, Number.MAX_SAFE_INTEGER),
      );
    }
    if (
      ![
        "messages.list",
        "messages.send",
        "turn.cancel",
        "approval.respond",
      ].includes(method)
    )
      throw new RpcError(-32601, "Method not found");
    const chatId = params.chatId;
    if (typeof chatId !== "string" || !/^deck:[a-f0-9-]{36}$/.test(chatId))
      throw badParams();
    const chat = this.state.chat(chatId);
    const bot = chat && this.bots.get(chat.botId);
    if (!bot) throw notFound();
    switch (method) {
      case "messages.list":
        return {
          ...this.state.messages(chatId, cursor(params.cursor, 0)),
          turn: this.state.latestTurn(chatId) ?? null,
          approval: bot.channel.approvals.get(chatId) ?? null,
        };
      case "messages.send": {
        const { clientMessageId, text } = params;
        if (
          !validId(clientMessageId) ||
          typeof text !== "string" ||
          !text.trim() ||
          text.length > INPUT_LIMIT
        )
          throw badParams();
        const sent = this.state.send(chatId, clientMessageId, text);
        if (!sent)
          throw new RpcError(-32005, "Chat already has an active turn");
        if (!sent.duplicate) {
          bot.channel.accepted(sent.message);
          if (!bot.relay.receiveDeck(sent.message, deviceId))
            bot.channel.turn(chatId, sent.message.seq, "interrupted");
        }
        return sent;
      }
      case "turn.cancel": {
        const turnId = cursor(params.turnId, 0);
        if (!turnId) throw badParams();
        const active = this.state.active(chatId);
        return {
          cancelled:
            active?.seq === turnId && (await bot.relay.cancelDeck(chatId)),
        };
      }
      case "approval.respond": {
        const approvalId = cursor(params.approvalId, 0);
        const optionId = params.optionId;
        if (
          !approvalId ||
          (optionId !== null &&
            (typeof optionId !== "string" || optionId.length > 1024))
        )
          throw badParams();
        return {
          accepted: bot.relay.respondDeck(chatId, approvalId, optionId),
        };
      }
    }
  }
}
