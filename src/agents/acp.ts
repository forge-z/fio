import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  AgentExited,
  AgentPromptError,
  AgentTimeout,
  isQuotaExceededError,
} from "./errors.js";
import { McpOauthProxy } from "./mcp-proxy.js";
import {
  AgentSessionError,
  applyChoices,
  SessionQuotaError,
  SessionSetupError,
  type Choices,
} from "./options.js";
import type { Logger } from "../channels/channel.js";
import { ensureCodexHome } from "../codex-home.js";
import { isDevinAcp } from "../devin.js";

export { AgentExited };

/**
 * One ACP agent process. fio is the ACP client: it spawns the agent, calls
 * `initialize`, creates or loads sessions, sends prompts and answers
 * permission requests. The agent owns tools and thinking.
 *
 * The `/unstable` SDK entrypoint is used because turn `usage` on
 * `PromptResponse` is an unstable ACP field; the stable `usage_update`
 * session update (context used/size) is read the same way.
 */

export interface AgentProcessOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  log: Logger;
  /** Answers `session/request_permission`. */
  onPermission: (
    request: acp.RequestPermissionRequest,
  ) => Promise<acp.RequestPermissionResponse>;
  /** Deadline for spawn + `initialize`. `npx` may download first. */
  startTimeoutMs?: number;
  /** Stop the whole process group, including during initialization. */
  signal?: AbortSignal;
  choices?: Choices;
  sessionMode?: string | readonly string[];
  sessionTimeoutMs?: number;
}

export interface PromptResult {
  stopReason: acp.StopReason;
  /** Concatenated `agent_message_chunk` text. */
  text: string;
  /** Raw PromptResponse usage. Its scope depends on the adapter. */
  usage?: acp.Usage;
  agentInfo?: acp.Implementation;
  /** Latest context snapshot received during this prompt only. */
  context?: { used: number; size: number };
  /** Cumulative session snapshot, never a prompt cost. */
  sessionCostUsd?: number;
}

interface Collector {
  text: string;
  toolGap?: boolean;
  context?: PromptResult["context"];
  sessionCostUsd?: number;
  onUpdate?: (update: acp.SessionUpdate) => void;
}

const FIO_VERSION = "0.1.0";

export class AcpAgent {
  readonly mcpProxy = new McpOauthProxy();
  info?: { name: string; version: string };
  capabilities: acp.AgentCapabilities = {};
  /** Resolves with a short reason once the process is gone. */
  readonly exited: Promise<string>;
  private readonly child: ChildProcess;
  private readonly connection: acp.ClientConnection;
  private readonly collectors = new Map<string, Collector>();
  private exitReason?: string;

  private constructor(private readonly options: AgentProcessOptions) {
    // Own process group, so `npx` and whatever it starts are stopped together.
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.exited = new Promise((resolve) => {
      const done = (reason: string) => {
        if (this.exitReason) return;
        this.mcpProxy.close();
        this.exitReason = reason;
        resolve(reason);
      };
      this.child.once("error", (error) => {
        done((error as NodeJS.ErrnoException).code ?? error.message);
        this.connection?.close(error);
      });
      this.child.once("exit", (code, signal) =>
        done(signal ? `signal ${signal}` : `code ${code}`),
      );
    });
    this.pipeStderr();
    this.connection = acp
      .client({ name: "fio" })
      .onNotification(acp.methods.client.session.update, ({ params }) =>
        this.update(params),
      )
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) =>
        this.handlePermission(params),
      )
      .connect(
        acp.ndJsonStream(
          Writable.toWeb(this.child.stdin!) as WritableStream<Uint8Array>,
          Readable.toWeb(this.child.stdout!) as ReadableStream<Uint8Array>,
        ),
      );
    // The ACP stream can close while the child is still running.
    this.connection.signal.addEventListener(
      "abort",
      () => this.mcpProxy.close(),
      {
        once: true,
      },
    );
    // A write to a dead pipe must not crash fio.
    this.child.stdin!.on("error", () => {});
  }

  /** Spawns the agent and runs `initialize`. */
  static async start(options: AgentProcessOptions) {
    const signal = options.signal;
    signal?.throwIfAborted();
    ensureCodexHome(options.env, options.cwd);
    const agent = new AcpAgent(options);
    signal?.addEventListener("abort", agent.abort, { once: true });
    try {
      const request = agent.connection.agent.request(
        acp.methods.agent.initialize,
        {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { session: { compaction: {} } },
          clientInfo: { name: "fio", version: FIO_VERSION },
        },
      );
      const init = await agent.guard(
        request,
        options.startTimeoutMs ?? 120_000,
      );
      agent.capabilities = init.agentCapabilities ?? {};
      if (init.agentInfo)
        agent.info = {
          name: init.agentInfo.name,
          version: init.agentInfo.version,
        };
      if (init.protocolVersion !== acp.PROTOCOL_VERSION)
        options.log.warn(
          `agent speaks ACP v${init.protocolVersion}; fio speaks v${acp.PROTOCOL_VERSION}.`,
        );
      return agent;
    } catch (error) {
      await agent.close();
      if (isQuotaExceededError(error)) throw new SessionQuotaError();
      throw new Error(
        `the agent did not start (${error instanceof Error ? error.message : String(error)}). Check agent.command and agent.args`,
        { cause: error },
      );
    }
  }

  get alive() {
    return !this.exitReason && !this.connection.signal.aborted;
  }

  get canLoad() {
    return this.capabilities.loadSession === true;
  }

  get pid() {
    return this.child.pid;
  }

  private sessionOptions = new Map<string, acp.SessionConfigOption[]>();
  private sessionModes = new Map<string, string>();
  private toolCalls = new Map<
    string,
    Map<string, { title?: string; kind?: acp.ToolCallUpdate["kind"] }>
  >();

  private handlePermission(request: acp.RequestPermissionRequest) {
    const cached = this.toolCalls
      .get(request.sessionId)
      ?.get(request.toolCall.toolCallId);
    const title = request.toolCall.title?.trim()
      ? request.toolCall.title
      : (cached?.title ?? request.toolCall.title);
    const kind = request.toolCall.kind ?? cached?.kind;
    const enriched =
      title !== request.toolCall.title || kind !== request.toolCall.kind
        ? { ...request, toolCall: { ...request.toolCall, title, kind } }
        : request;
    return this.options.onPermission(enriched);
  }

  configs(sessionId: string) {
    return this.sessionOptions.get(sessionId) ?? [];
  }

  mode(sessionId: string) {
    return this.sessionModes?.get(sessionId);
  }

  async choose(sessionId: string, choices: Choices) {
    const options = await applyChoices(
      this.configs(sessionId),
      choices,
      async (configId, value) => {
        const result = await this.guard(
          this.connection.agent.request(
            acp.methods.agent.session.setConfigOption,
            { sessionId, configId, value },
          ),
          30_000,
        );
        this.sessionOptions.set(sessionId, result.configOptions);
        return result.configOptions;
      },
    );
    this.sessionOptions.set(sessionId, options);
    return options;
  }

  private configure(
    sessionId: string,
    options?: acp.SessionConfigOption[] | null,
  ) {
    this.sessionOptions.set(sessionId, options ?? this.configs(sessionId));
    return this.choose(sessionId, this.options.choices ?? {});
  }

  private resolveTargetMode(
    requested: string | readonly string[],
    available: readonly string[],
    current: string | undefined,
    error: SessionSetupError,
  ): string | undefined {
    const candidates =
      requested === "auto"
        ? ["auto", "accept-edits"]
        : typeof requested === "string"
          ? [requested]
          : requested;
    const target = candidates.find(
      (mode) => current === mode || available.includes(mode),
    );
    if (
      target ||
      requested === "auto" ||
      requested === "bypass" ||
      typeof requested !== "string"
    )
      return target;
    throw error;
  }

  private async configureMode(
    sessionId: string,
    response: acp.NewSessionResponse | acp.LoadSessionResponse,
    signal?: AbortSignal,
  ) {
    const modeId = this.options.sessionMode;
    if (!modeId) return response.configOptions;
    const harnessName = isDevinAcp(this.options) ? "Devin" : "Antigravity";
    const error = new SessionSetupError(
      typeof modeId === "string"
        ? `${harnessName} could not apply the selected approval mode. Check ${harnessName} approvals in fio setup.`
        : "The harness could not apply the scheduled approval mode.",
    );
    const option = response.configOptions?.find(
      (option) => option.category === "mode" && option.type === "select",
    );
    signal?.throwIfAborted();
    try {
      if (option?.type === "select") {
        const values = option.options.flatMap((item) =>
          "options" in item ? item.options : [item],
        );
        const target = this.resolveTargetMode(
          modeId,
          values.map((value) => value.value),
          option.currentValue,
          error,
        );
        if (!target) {
          this.sessionModes.set(sessionId, option.currentValue);
          return response.configOptions;
        }
        if (option.currentValue === target) {
          this.sessionModes.set(sessionId, target);
          return response.configOptions;
        }
        const result = await this.guard(
          this.connection.agent.request(
            acp.methods.agent.session.setConfigOption,
            {
              sessionId,
              configId: option.id,
              value: target,
            },
          ),
          30_000,
          signal,
        );
        if (
          !result.configOptions.some(
            (next) =>
              next.id === option.id &&
              next.type === "select" &&
              next.currentValue === target,
          )
        )
          throw error;
        this.sessionModes.set(sessionId, target);
        return result.configOptions;
      }
      if (response.modes) {
        const target = this.resolveTargetMode(
          modeId,
          response.modes.availableModes.map((mode) => mode.id),
          response.modes.currentModeId,
          error,
        );
        if (!target) {
          this.sessionModes.set(sessionId, response.modes.currentModeId);
          return response.configOptions;
        }
        if (response.modes.currentModeId === target) {
          this.sessionModes.set(sessionId, target);
          return response.configOptions;
        }
        await this.guard(
          this.connection.agent.request(acp.methods.agent.session.setMode, {
            sessionId,
            modeId: target,
          }),
          30_000,
          signal,
        );
        this.sessionModes.set(sessionId, target);
        return response.configOptions;
      }
      if (
        modeId === "auto" ||
        modeId === "bypass" ||
        typeof modeId !== "string"
      )
        return response.configOptions;
      throw error;
    } catch (cause) {
      signal?.throwIfAborted();
      if (isQuotaExceededError(cause)) throw new SessionQuotaError();
      throw error;
    }
  }

  private hasMcpSecrets = false;

  private async openSession<T>(
    servers: acp.McpServer[],
    request: Promise<T>,
    signal?: AbortSignal,
  ) {
    // An adapter may echo the entire request in its diagnostics.
    this.hasMcpSecrets ||= servers.some(
      (server) =>
        server.name === "fio-schedule" ||
        server.name === "fio-web" ||
        server.name === "fio-files" ||
        server.name === "fio-team" ||
        ("headers" in server
          ? server.headers.length > 0
          : "env" in server && server.env.length > 0),
    );
    try {
      return await this.guard(request, this.options.sessionTimeoutMs, signal);
    } catch (error) {
      // The guard only stops waiting. Disconnect to reject the outstanding
      // RPC and prevent a late open from racing a retry in the same process.
      if (signal && (signal.aborted || error instanceof AgentTimeout)) {
        await this.close();
        signal.throwIfAborted();
        throw new SessionSetupError("Agent session setup timed out.");
      }
      this.mcpProxy.reset();
      // Never replace a session on quota, even without MCP credentials.
      if (isQuotaExceededError(error)) throw new SessionQuotaError();
      // Preserve the relay's missing-session fallback without echoing
      // request arguments (including the private scheduling grant).
      if (error instanceof acp.RequestError && error.code === -32002)
        throw new Error("Agent resource not found.");
      if (this.hasMcpSecrets && !(error instanceof AgentExited))
        throw new AgentSessionError(error);
      throw error;
    }
  }

  async newSession(
    cwd: string,
    mcpServers: acp.McpServer[],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const response = await this.openSession(
      mcpServers,
      this.connection.agent.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers,
      }),
      signal,
    );
    const sessionId = response.sessionId;
    try {
      const configOptions = await this.configure(
        sessionId,
        await this.configureMode(sessionId, response, signal),
      );
      return { sessionId, configOptions };
    } catch (error) {
      if (this.options.sessionMode && signal?.aborted) await this.close();
      else await this.closeSession(sessionId);
      throw error;
    }
  }

  /** `session/load`. History the agent replays while loading is ignored. */
  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: acp.McpServer[],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const response = await this.openSession(
      mcpServers,
      this.connection.agent.request(acp.methods.agent.session.load, {
        sessionId,
        cwd,
        mcpServers,
      }),
      signal,
    );
    try {
      await this.configure(
        sessionId,
        await this.configureMode(sessionId, response, signal),
      );
    } catch (error) {
      // A retry must not load an already open session into this process.
      await this.close();
      throw error;
    }
  }

  /** Best effort unless the relay may need to reload a retained binding. */
  async closeSession(sessionId: string, { retireOnFailure = false } = {}) {
    this.mcpProxy.reset();
    this.sessionOptions.delete(sessionId);
    this.sessionModes?.delete(sessionId);
    this.toolCalls.delete(sessionId);
    if (!this.capabilities.sessionCapabilities?.close) return;
    try {
      await this.guard(
        this.connection.agent.request(acp.methods.agent.session.close, {
          sessionId,
        }),
        5_000,
      );
    } catch {
      // A retained binding must only be reloaded into a fresh process.
      if (retireOnFailure) await this.close();
    }
  }

  async prompt(
    sessionId: string,
    prompt: acp.ContentBlock[],
    onUpdate?: (update: acp.SessionUpdate) => void,
  ): Promise<PromptResult> {
    const collector: Collector = { text: "", onUpdate };
    this.collectors.set(sessionId, collector);
    this.mcpProxy.resume();
    try {
      const response = await this.guard(
        this.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt,
        }),
      );
      if (response.stopReason === "cancelled") this.mcpProxy.cancel();
      return {
        stopReason: response.stopReason,
        text: collector.text,
        ...(response.usage ? { usage: response.usage } : {}),
        agentInfo: this.info,
        context: collector.context,
        ...(collector.sessionCostUsd !== undefined && {
          sessionCostUsd: collector.sessionCostUsd,
        }),
      };
    } catch (error) {
      if (
        isQuotaExceededError(error) ||
        (this.hasMcpSecrets && !(error instanceof AgentExited))
      )
        throw new AgentPromptError(error);
      throw error;
    } finally {
      if (this.collectors.get(sessionId) === collector) {
        this.collectors.delete(sessionId);
        this.toolCalls.delete(sessionId);
      }
    }
  }

  async cancel(sessionId: string) {
    this.mcpProxy.cancel();
    if (!this.alive) return;
    await this.connection.agent
      .notify(acp.methods.agent.session.cancel, { sessionId })
      .catch(() => undefined);
  }

  private readonly abort = () => void this.close();
  private closing?: Promise<void>;

  /** Closes the connection and stops the process group. */
  close() {
    return (this.closing ??= this.shutdown());
  }

  private async shutdown() {
    this.mcpProxy.close();
    this.options.signal?.removeEventListener("abort", this.abort);
    this.connection.close();
    this.child.stdin?.end();
    if (!this.exitReason) {
      this.signal("SIGTERM");
      const timer = setTimeout(() => this.signal("SIGKILL"), 3000);
      await this.exited;
      clearTimeout(timer);
    }
    // A scheduled launcher can exit while descendants still hold its
    // pipes or ignore SIGTERM. Stop any remaining members of our group.
    if (this.options.signal && process.platform !== "win32")
      this.signal("SIGKILL");
  }

  private signal(name: NodeJS.Signals) {
    try {
      if (this.child.pid && process.platform !== "win32")
        process.kill(-this.child.pid, name);
      else this.child.kill(name);
    } catch {
      /* Already gone. */
    }
  }

  private update(params: acp.SessionNotification) {
    const update = params.update;
    if (update.sessionUpdate === "config_option_update") {
      this.sessionOptions.set(params.sessionId, update.configOptions);
      const modeOption = update.configOptions.find(
        (option) => option.category === "mode" && option.type === "select",
      );
      if (modeOption?.type === "select")
        this.sessionModes.set(params.sessionId, modeOption.currentValue);
    } else if (update.sessionUpdate === "current_mode_update") {
      this.sessionModes.set(params.sessionId, update.currentModeId);
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      let calls = this.toolCalls.get(params.sessionId);
      if (!calls) {
        calls = new Map();
        this.toolCalls.set(params.sessionId, calls);
      }
      const prev = calls.get(update.toolCallId);
      const title = update.title?.trim() ? update.title : prev?.title;
      const kind = update.kind ?? prev?.kind;
      if (title !== undefined || kind !== undefined)
        calls.set(update.toolCallId, { title, kind });
    }
    const collector = this.collectors.get(params.sessionId);
    if (!collector) return;
    if (update.sessionUpdate === "usage_update") {
      collector.context = { used: update.used, size: update.size };
      if (update.cost)
        collector.sessionCostUsd =
          update.cost.currency === "USD" ? update.cost.amount : undefined;
    }
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text"
    ) {
      // Chunks are kept exactly. Text written before a tool call is its own
      // paragraph, so it is not glued to the text that follows the call.
      const chunk = update.content.text;
      if (collector.toolGap && /\S$/.test(collector.text) && /^\S/.test(chunk))
        collector.text += "\n\n";
      if (chunk) collector.toolGap = false;
      collector.text += chunk;
    } else if (update.sessionUpdate === "tool_call" && collector.text)
      collector.toolGap = true;
    collector.onUpdate?.(update);
  }

  /** Bounds the wait. The caller owns cleanup of the underlying request. */
  private async guard<T>(
    request: Promise<T>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const deadline =
      timeoutMs === undefined && !signal
        ? undefined
        : new Promise<never>((_, reject) => {
            if (signal) {
              abort = () => reject(signal.reason);
              signal.addEventListener("abort", abort, { once: true });
            }
            if (timeoutMs !== undefined)
              timer = setTimeout(
                () =>
                  reject(new AgentTimeout(`no answer within ${timeoutMs} ms`)),
                timeoutMs,
              );
          });
    try {
      return await (deadline ? Promise.race([request, deadline]) : request);
    } catch (error) {
      if (!this.alive || this.connection.signal.aborted) {
        const reason = await Promise.race([
          this.exited,
          new Promise<string>((resolve) =>
            setTimeout(() => resolve("connection closed"), 500),
          ),
        ]);
        throw new AgentExited(
          reason === "connection closed"
            ? reason
            : `${reason}, connection closed`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  private pipeStderr() {
    let buffer = "";
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      if (this.hasMcpSecrets) return;
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trimEnd();
        buffer = buffer.slice(index + 1);
        if (line) this.options.log.info(`agent stderr: ${line.slice(0, 500)}`);
      }
      if (buffer.length > 4000) buffer = buffer.slice(-4000);
    });
  }
}
