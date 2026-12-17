import { randomUUID } from "node:crypto";
import type { A2aPeerConfig } from "../config.js";
import type { LookupHost } from "../web/local.js";
import {
  A2aError,
  a2aHttpRequest,
  isLocalDevLoopbackUrl,
  type A2aTransport,
} from "./egress.js";

const CARD_MAX_BYTES = 256 * 1024;
const RPC_MAX_BYTES = 1024 * 1024;
const REPLY_MAX_CHARS = 32_768;
const A2A_VERSION = "1.0";

const NON_TERMINAL_STATES = new Set([
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
]);

export interface A2aClientOptions {
  transport?: A2aTransport;
  lookupHost?: LookupHost;
  privateHosts?: readonly string[];
  now?: () => number;
  cardTtlMs?: number;
  cardTimeoutMs?: number;
  sendTimeoutMs?: number;
  pollTimeoutMs?: number;
  cancelTimeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  maxTotalMs?: number;
}

export interface A2aCallRequest {
  peer: A2aPeerConfig;
  token: string;
  message: string;
  contextId?: string;
  signal?: AbortSignal;
}

export interface A2aCallResult {
  status: "completed" | "input_required";
  text: string;
  contextId?: string;
  taskId?: string;
}

interface A2aPart {
  text?: unknown;
}

interface A2aMessage {
  role?: unknown;
  parts?: unknown;
  contextId?: unknown;
  taskId?: unknown;
}

interface A2aArtifact {
  parts?: unknown;
}

interface A2aTask {
  id?: unknown;
  contextId?: unknown;
  status?: {
    state?: unknown;
    message?: A2aMessage;
  };
  artifacts?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateToken(token: string) {
  const trimmed = token.trim();
  if (!trimmed || /[^ -~]/.test(trimmed))
    throw new A2aError("A2A peer token is missing or invalid.");
  return trimmed;
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new A2aError(`A2A peer returned invalid JSON for ${label}.`);
  }
}

function extractPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const out: string[] = [];
  for (const part of parts as A2aPart[]) {
    if (isRecord(part) && typeof part.text === "string" && part.text.trim())
      out.push(part.text);
  }
  return out.join("\n").trim();
}

function extractTaskText(task: A2aTask): string {
  const sections: string[] = [];
  if (Array.isArray(task.artifacts)) {
    for (const artifact of task.artifacts as A2aArtifact[]) {
      if (!isRecord(artifact)) continue;
      const text = extractPartsText(artifact.parts);
      if (text) sections.push(text);
    }
  }
  if (!sections.length && isRecord(task.status?.message)) {
    const text = extractPartsText(task.status.message.parts);
    if (text) sections.push(text);
  }
  return sections.join("\n\n").trim().slice(0, REPLY_MAX_CHARS);
}

function unwrapTask(result: unknown): A2aTask | undefined {
  if (!isRecord(result)) return undefined;
  const candidate = isRecord(result.task) ? result.task : result;
  if (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    isRecord(candidate.status) &&
    typeof candidate.status.state === "string"
  )
    return candidate as A2aTask;
  return undefined;
}

function unwrapMessage(result: unknown): A2aMessage | undefined {
  if (!isRecord(result)) return undefined;
  const candidate = isRecord(result.message) ? result.message : result;
  if (Array.isArray(candidate.parts)) return candidate as A2aMessage;
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function validateAgentCard(
  card: unknown,
  endpointUrl: URL,
  allowPrivate = false,
) {
  if (!isRecord(card))
    throw new A2aError("A2A Agent Card must be a JSON object.");
  if (typeof card.name !== "string" || !card.name.trim())
    throw new A2aError("A2A Agent Card is missing a valid name.");
  if (
    !Array.isArray(card.supportedInterfaces) ||
    !card.supportedInterfaces.length
  )
    throw new A2aError("A2A Agent Card has no supportedInterfaces.");
  const expected = endpointUrl.href;
  const matched = card.supportedInterfaces.some((iface) => {
    if (!isRecord(iface)) return false;
    if (iface.protocolBinding !== "JSONRPC") return false;
    if (
      typeof iface.protocolVersion !== "string" ||
      !/^1\.0(?:\.\d+)?$/.test(iface.protocolVersion)
    )
      return false;
    if (typeof iface.url !== "string" || !URL.canParse(iface.url)) return false;
    const parsed = new URL(iface.url);
    const validScheme =
      (parsed.protocol === "https:" && !parsed.port) ||
      (allowPrivate && isLocalDevLoopbackUrl(parsed));
    return (
      validScheme &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.href === expected
    );
  });
  if (!matched)
    throw new A2aError(
      "A2A Agent Card does not advertise the configured JSON-RPC 1.0 endpoint.",
    );
}

export class A2aClient {
  private readonly now: () => number;
  private readonly cardTtlMs: number;
  private readonly cardTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly pollTimeoutMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly maxTotalMs: number;
  private readonly validatedCards = new Map<string, number>();

  constructor(private readonly options: A2aClientOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cardTtlMs = options.cardTtlMs ?? 5 * 60_000;
    this.cardTimeoutMs = options.cardTimeoutMs ?? 15_000;
    this.sendTimeoutMs = options.sendTimeoutMs ?? 60_000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 15_000;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 5_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 30;
    this.maxTotalMs = options.maxTotalMs ?? 90_000;
  }

  private async ensureCard(
    peer: A2aPeerConfig,
    token: string,
    signal?: AbortSignal,
  ) {
    const cacheKey = `${peer.name}\0${peer.cardUrl}\0${peer.endpoint}\0${Boolean(peer.allowPrivate)}`;
    const cachedUntil = this.validatedCards.get(cacheKey);
    if (cachedUntil !== undefined && this.now() < cachedUntil) return;

    const cardUrl = new URL(peer.cardUrl);
    const endpointUrl = new URL(peer.endpoint);
    const baseHeaders = { Accept: "application/json" };
    let response = await a2aHttpRequest({
      url: cardUrl,
      method: "GET",
      headers: baseHeaders,
      timeoutMs: this.cardTimeoutMs,
      maxBytes: CARD_MAX_BYTES,
      signal,
      transport: this.options.transport,
      lookupHost: this.options.lookupHost,
      privateHosts: this.options.privateHosts,
      allowPrivate: peer.allowPrivate,
    });
    // Only send the peer token to the Agent Card if the card is on the exact
    // same origin as the configured endpoint and explicitly challenges with 401.
    if (response.status === 401 && cardUrl.origin === endpointUrl.origin) {
      response = await a2aHttpRequest({
        url: cardUrl,
        method: "GET",
        headers: { ...baseHeaders, Authorization: `Bearer ${token}` },
        timeoutMs: this.cardTimeoutMs,
        maxBytes: CARD_MAX_BYTES,
        signal,
        transport: this.options.transport,
        lookupHost: this.options.lookupHost,
        privateHosts: this.options.privateHosts,
        allowPrivate: peer.allowPrivate,
      });
    }
    if (response.status < 200 || response.status >= 300)
      throw new A2aError(
        `A2A Agent Card request failed with HTTP ${response.status}.`,
      );
    const card = parseJson(response.text, "Agent Card");
    validateAgentCard(card, endpointUrl, peer.allowPrivate);
    this.validatedCards.set(cacheKey, this.now() + this.cardTtlMs);
  }

  private async rpc(
    endpointUrl: URL,
    token: string,
    method: "SendMessage" | "GetTask" | "CancelTask",
    params: Record<string, unknown>,
    timeoutMs: number,
    allowPrivate: boolean | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = randomUUID();
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    const response = await a2aHttpRequest({
      url: endpointUrl,
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "A2A-Version": A2A_VERSION,
        Authorization: `Bearer ${token}`,
      },
      body: payload,
      timeoutMs,
      maxBytes: RPC_MAX_BYTES,
      signal,
      transport: this.options.transport,
      lookupHost: this.options.lookupHost,
      privateHosts: this.options.privateHosts,
      allowPrivate,
    });
    if (response.status < 200 || response.status >= 300)
      throw new A2aError(`A2A ${method} failed with HTTP ${response.status}.`);
    const body = parseJson(response.text, method);
    if (!isRecord(body) || body.jsonrpc !== "2.0" || body.id !== id)
      throw new A2aError(
        `A2A ${method} returned a malformed JSON-RPC envelope.`,
      );
    if (isRecord(body.error)) {
      const code =
        typeof body.error.code === "number" ? ` (${body.error.code})` : "";
      throw new A2aError(`A2A ${method} returned JSON-RPC error${code}.`);
    }
    if (!Object.hasOwn(body, "result"))
      throw new A2aError(`A2A ${method} response is missing result.`);
    return body.result;
  }

  private async cancelRemoteTask(
    endpointUrl: URL,
    token: string,
    taskId: string,
    allowPrivate: boolean | undefined,
  ) {
    try {
      await this.rpc(
        endpointUrl,
        token,
        "CancelTask",
        { id: taskId },
        this.cancelTimeoutMs,
        allowPrivate,
      );
    } catch {
      // Best-effort cancellation on local abort.
    }
  }

  async call(request: A2aCallRequest): Promise<A2aCallResult> {
    const token = validateToken(request.token);
    const signal = request.signal;
    signal?.throwIfAborted();
    const deadline = this.now() + this.maxTotalMs;
    await this.ensureCard(request.peer, token, signal);
    signal?.throwIfAborted();

    const endpointUrl = new URL(request.peer.endpoint);
    const message: Record<string, unknown> = {
      messageId: randomUUID(),
      role: "ROLE_USER",
      parts: [{ text: request.message }],
    };
    if (request.contextId) message.contextId = request.contextId;

    const allowPrivate = request.peer.allowPrivate;
    const remainingSend = Math.max(1, deadline - this.now());
    const sendResult = await this.rpc(
      endpointUrl,
      token,
      "SendMessage",
      {
        message,
        configuration: {
          returnImmediately: false,
          acceptedOutputModes: ["text/plain"],
        },
      },
      Math.min(this.sendTimeoutMs, remainingSend),
      allowPrivate,
      signal,
    );

    const directMessage = unwrapMessage(sendResult);
    const initialTask = unwrapTask(sendResult);
    if (!initialTask && directMessage) {
      return {
        status: "completed",
        text: extractPartsText(directMessage.parts).slice(0, REPLY_MAX_CHARS),
        contextId:
          typeof directMessage.contextId === "string" &&
          directMessage.contextId.trim()
            ? directMessage.contextId.trim()
            : request.contextId,
      };
    }
    if (!initialTask)
      throw new A2aError(
        "A2A SendMessage returned neither a valid Task nor a Message.",
      );

    let task = initialTask;
    const taskId = task.id as string;
    let attempts = 0;

    while (NON_TERMINAL_STATES.has(task.status?.state as string)) {
      if (signal?.aborted) {
        await this.cancelRemoteTask(endpointUrl, token, taskId, allowPrivate);
        throw new A2aError("A2A call cancelled.");
      }
      if (attempts >= this.maxPollAttempts || this.now() >= deadline) {
        throw new A2aError(
          "A2A peer task did not finish within the polling limit.",
        );
      }
      const waitMs = Math.min(
        this.pollIntervalMs,
        Math.max(0, deadline - this.now()),
      );
      try {
        await sleep(waitMs, signal);
      } catch {
        await this.cancelRemoteTask(endpointUrl, token, taskId, allowPrivate);
        throw new A2aError("A2A call cancelled.");
      }
      attempts++;
      const remainingPoll = Math.max(1, deadline - this.now());
      try {
        const pollResult = await this.rpc(
          endpointUrl,
          token,
          "GetTask",
          { id: taskId },
          Math.min(this.pollTimeoutMs, remainingPoll),
          allowPrivate,
          signal,
        );
        const nextTask = unwrapTask(pollResult);
        if (!nextTask)
          throw new A2aError("A2A GetTask returned an invalid Task.");
        task = nextTask;
      } catch (error) {
        if (signal?.aborted) {
          await this.cancelRemoteTask(endpointUrl, token, taskId, allowPrivate);
          throw new A2aError("A2A call cancelled.");
        }
        throw error;
      }
    }

    const contextId =
      typeof task.contextId === "string" && task.contextId.trim()
        ? task.contextId.trim()
        : request.contextId;
    const state = task.status?.state as string;
    if (state === "TASK_STATE_COMPLETED") {
      return {
        status: "completed",
        text: extractTaskText(task),
        contextId,
        taskId,
      };
    }
    if (state === "TASK_STATE_INPUT_REQUIRED") {
      return {
        status: "input_required",
        text: extractTaskText(task),
        contextId,
        taskId,
      };
    }
    if (state === "TASK_STATE_CANCELED")
      throw new A2aError("A2A peer task was canceled.");
    if (state === "TASK_STATE_AUTH_REQUIRED")
      throw new A2aError("A2A peer requires additional authentication.");
    if (state === "TASK_STATE_REJECTED")
      throw new A2aError("A2A peer rejected the request.");
    if (state === "TASK_STATE_FAILED") {
      const detail = isRecord(task.status?.message)
        ? extractPartsText(task.status.message.parts).slice(0, 500)
        : "";
      throw new A2aError(
        detail ? `A2A peer task failed: ${detail}` : "A2A peer task failed.",
      );
    }
    throw new A2aError(`A2A peer returned unsupported task state "${state}".`);
  }
}
