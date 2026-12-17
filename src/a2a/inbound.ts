import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { AcpAgent } from "../agents/acp.js";
import { agentEnv, type A2aServeConfig, type BotConfig } from "../config.js";
import { denyPermission } from "../relay/approvals.js";
import { readSecret } from "../secrets.js";
import { InboundTasks, RpcError, taskStates, textLimit } from "./tasks.js";

const bodyLimit = 128 * 1024;
const version = "1.0";
const textMode = "text/plain";
const bearerPattern = /^[a-z\d._~+/-]+=*$/i;
const digest = (value: string) => createHash("sha256").update(value).digest();
const errors: Record<number, string> = {
  [-32001]: "TASK_NOT_FOUND",
  [-32002]: "TASK_NOT_CANCELABLE",
  [-32003]: "PUSH_NOTIFICATION_NOT_SUPPORTED",
  [-32004]: "UNSUPPORTED_OPERATION",
  [-32005]: "CONTENT_TYPE_NOT_SUPPORTED",
  [-32007]: "EXTENDED_AGENT_CARD_NOT_CONFIGURED",
  [-32009]: "VERSION_NOT_SUPPORTED",
};

function agentCard({ publicUrl, skillDescription }: A2aServeConfig) {
  return {
    name: "Fio A2A",
    description: skillDescription,
    version: "0.1.0",
    supportedInterfaces: [
      { url: publicUrl, protocolBinding: "JSONRPC", protocolVersion: version },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    securitySchemes: {
      bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: [textMode],
    defaultOutputModes: [textMode],
    skills: [
      {
        id: "respond",
        name: "Respond",
        description: skillDescription,
        tags: ["text"],
      },
    ],
  };
}

function credentials(config: A2aServeConfig, dataDir: string) {
  const tokens = new Map<string, Buffer>();
  for (const { name, tokenEnv } of config.allow) {
    let token: string | undefined;
    try {
      token = (readSecret(dataDir, tokenEnv) ?? process.env[tokenEnv])?.trim();
    } catch {
      // Treat unreadable and missing credentials alike.
    }
    if (!token || !bearerPattern.test(token))
      throw new Error(
        `a2a.serve.allow.${name} has an unavailable or invalid Bearer credential.`,
      );
    const hashed = digest(token);
    for (const other of tokens.values())
      if (timingSafeEqual(other, hashed))
        throw new Error(
          "Inbound A2A peers must use different Bearer credentials.",
        );
    tokens.set(name, hashed);
  }
  return (header: string | undefined) => {
    const token = /^Bearer +([^ ]+)$/i.exec(header ?? "")?.[1];
    if (!token || !bearerPattern.test(token)) return;
    const hashed = digest(token);
    let peer: string | undefined;
    for (const [name, expected] of tokens)
      if (timingSafeEqual(expected, hashed)) peer = name;
    return peer;
  };
}

async function execute(
  bot: BotConfig,
  bots: BotConfig[],
  text: string,
  signal: AbortSignal,
) {
  const output = new AbortController();
  const turnSignal = AbortSignal.any([signal, output.signal]);
  const { command, args, cwd, model, effort } = bot.agent;
  const agent = await AcpAgent.start({
    command,
    args,
    cwd,
    env: agentEnv(bot, bots),
    signal: turnSignal,
    choices: { model, effort },
    log: { info() {}, warn() {}, error() {} },
    onPermission: async (request) => denyPermission(request),
  });
  try {
    const { sessionId } = await agent.newSession(cwd, [], turnSignal);
    let length = 0;
    const result = await agent.prompt(
      sessionId,
      [{ type: "text", text }],
      (update) => {
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text"
        ) {
          length += update.content.text.length;
          if (length > textLimit) output.abort();
        }
      },
    );
    turnSignal.throwIfAborted();
    if (result.stopReason !== "end_turn")
      throw new Error("ACP turn did not complete.");
    return result.text.trim();
  } finally {
    await agent.close();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
  throw new RpcError(-32602, "Invalid params.");
}

function identifier(value: unknown, optional = false) {
  if (optional && (value === undefined || value === "")) return;
  if (typeof value !== "string" || !value.trim() || value.length > 256)
    invalid();
  return value;
}

function validateHistory(value: unknown) {
  if (
    value !== undefined &&
    (!Number.isInteger(value) || (value as number) < 0)
  )
    invalid();
}

async function rpc(
  tasks: InboundTasks,
  peer: string,
  method: string,
  raw: unknown,
) {
  switch (method) {
    case "SendStreamingMessage":
    case "SubscribeToTask":
      throw new RpcError(-32004, "Streaming is not supported.");
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig":
      throw new RpcError(-32003, "Push notifications are not supported.");
    case "GetExtendedAgentCard":
      throw new RpcError(-32007, "No extended Agent Card is configured.");
    case "SendMessage": {
      if (!record(raw) || !record(raw.message)) invalid();
      const { message, configuration = {} } = raw;
      if (!record(configuration)) invalid();
      if (configuration.taskPushNotificationConfig !== undefined)
        throw new RpcError(-32003, "Push notifications are not supported.");
      const { returnImmediately = false, acceptedOutputModes } = configuration;
      validateHistory(configuration.historyLength);
      if (typeof returnImmediately !== "boolean") invalid();
      if (acceptedOutputModes !== undefined) {
        if (
          !Array.isArray(acceptedOutputModes) ||
          acceptedOutputModes.some((mode) => typeof mode !== "string")
        )
          invalid();
        if (
          acceptedOutputModes.length &&
          !acceptedOutputModes.includes(textMode)
        )
          throw new RpcError(-32005, "Only text/plain output is supported.");
      }
      const messageId = identifier(message.messageId)!;
      const contextId = identifier(message.contextId, true);
      const taskId = identifier(message.taskId, true);
      if (taskId) {
        tasks.get(peer, taskId);
        throw new RpcError(-32004, "Tasks do not accept follow-up messages.");
      }
      if (
        message.role !== "ROLE_USER" ||
        !Array.isArray(message.parts) ||
        !message.parts.length
      )
        invalid();
      const parts: string[] = [];
      for (const part of message.parts) {
        if (
          !record(part) ||
          typeof part.text !== "string" ||
          ["raw", "url", "data"].some((key) => Object.hasOwn(part, key)) ||
          (part.mediaType !== undefined && part.mediaType !== textMode)
        )
          throw new RpcError(-32005, "Only text parts are supported.");
        parts.push(part.text);
      }
      const input = parts.join("\n");
      if (!input.trim() || input.length > textLimit) invalid();
      return {
        task: await tasks.send(
          peer,
          messageId,
          input,
          contextId,
          returnImmediately,
        ),
      };
    }
    case "GetTask":
    case "CancelTask": {
      if (!record(raw)) invalid();
      validateHistory(raw.historyLength);
      const id = identifier(raw.id)!;
      return method === "GetTask"
        ? tasks.get(peer, id)
        : tasks.cancel(peer, id);
    }
    case "ListTasks": {
      if (!record(raw)) invalid();
      const {
        pageSize = 50,
        pageToken = "",
        includeArtifacts = false,
        status,
        statusTimestampAfter,
      } = raw;
      validateHistory(raw.historyLength);
      if (
        typeof pageSize !== "number" ||
        !Number.isInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > 100 ||
        typeof pageToken !== "string" ||
        typeof includeArtifacts !== "boolean"
      )
        invalid();
      if (
        status !== undefined &&
        (typeof status !== "string" || !taskStates.has(status))
      )
        invalid();
      const after =
        typeof statusTimestampAfter === "string"
          ? Date.parse(statusTimestampAfter)
          : undefined;
      if (statusTimestampAfter !== undefined && !Number.isFinite(after))
        invalid();
      return tasks.list(peer, pageSize, pageToken, {
        contextId: identifier(raw.contextId, true),
        status,
        after,
        includeArtifacts,
      });
    }
    default:
      throw new RpcError(-32601, "Method not found.");
  }
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  if (Number(req.headers["content-length"]) > bodyLimit)
    throw new RpcError(-32600, "Request body is too large.");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > bodyLimit)
      throw new RpcError(-32600, "Request body is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new RpcError(-32700, "Parse error.");
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}

export function prepareInbound(
  config: A2aServeConfig,
  bot: BotConfig,
  bots: BotConfig[],
  dataDir: string,
) {
  const authenticate = credentials(config, dataDir);
  const card = agentCard(config);
  return {
    async listen() {
      const tasks = new InboundTasks((text, signal) =>
        execute(bot, bots, text, signal),
      );
      async function handle(req: IncomingMessage, res: ServerResponse) {
        if (req.method === "GET" && req.url === "/.well-known/agent-card.json")
          return json(res, 200, card);
        if (req.method !== "POST" || req.url !== "/a2a") {
          res.setHeader("Connection", "close");
          return json(res, 404, { error: "Not found." });
        }
        const peer =
          req.headersDistinct.authorization?.length === 1 &&
          authenticate(req.headers.authorization);
        if (!peer) {
          res.setHeader("WWW-Authenticate", 'Bearer realm="fio-a2a"');
          res.setHeader("Connection", "close");
          return json(res, 401, { error: "Unauthorized." });
        }
        let id: string | number | null = null;
        try {
          if (
            req.headers["content-type"]
              ?.split(";", 1)[0]
              ?.trim()
              .toLowerCase() !== "application/json"
          )
            throw new RpcError(-32005, "Expected application/json.");
          const envelope = await body(req);
          if (
            !record(envelope) ||
            envelope.jsonrpc !== "2.0" ||
            typeof envelope.method !== "string" ||
            (typeof envelope.id !== "string" &&
              typeof envelope.id !== "number" &&
              envelope.id !== null)
          )
            throw new RpcError(-32600, "Invalid request.");
          id = envelope.id;
          if (req.headers["a2a-version"] !== version)
            throw new RpcError(-32009, "Only A2A version 1.0 is supported.");
          const result = await rpc(
            tasks,
            peer,
            envelope.method,
            envelope.params ?? {},
          );
          json(res, 200, { jsonrpc: "2.0", id, result });
        } catch (error) {
          const code = error instanceof RpcError ? error.code : -32603;
          const reason = errors[code];
          if (!req.complete) res.setHeader("Connection", "close");
          json(res, 200, {
            jsonrpc: "2.0",
            id,
            error: {
              code,
              message:
                error instanceof RpcError ? error.message : "Internal error.",
              ...(reason
                ? {
                    data: [
                      {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        reason,
                        domain: "a2a-protocol.org",
                      },
                    ],
                  }
                : {}),
            },
          });
        }
      }
      const server = createServer(
        {
          requestTimeout: 15_000,
          headersTimeout: 10_000,
          connectionsCheckingInterval: 1000,
        },
        (req, res) => void handle(req, res).catch(() => res.destroy()),
      );
      server.maxConnections = 128;
      server.maxRequestsPerSocket = 100;
      try {
        server.listen(config.bind);
        await once(server, "listening");
      } catch (error) {
        await tasks.close();
        throw error;
      }
      return {
        async close() {
          const closed = new Promise<void>((resolve) =>
            server.close(() => resolve()),
          );
          server.closeAllConnections();
          await Promise.all([closed, tasks.close()]);
        },
      };
    },
  };
}
