/**
 * Fake ACP agent for tests. It speaks real ACP over stdio through the SDK's
 * agent side (`agent().onRequest(...).connect(ndJsonStream(...))`), so fio's
 * client code is exercised end to end without a real model.
 *
 * Environment:
 * - FAKE_AGENT_LOG: JSONL file; every request and notification is appended
 *   as `{pid, method, params}`.
 * - FAKE_AGENT_STATE: directory where sessions persist, so a new process can
 *   `session/load` a session created by an earlier one.
 * - FAKE_AGENT_LOAD=0: do not advertise `loadSession`.
 * - FAKE_CODEX: scripted per-prompt Codex ACP responses for telemetry tests.
 * - FAKE_AUTH_REQUIRED=1: `session/new` fails with ACP auth_required (-32000).
 * - FAKE_QUOTA_ON: fail the named setup RPC or `handoff` with ACP -32003.
 * - FAKE_AGENT_INFO=name@version: overrides the advertised agentInfo.
 * - FAKE_REJECT_MCP=1: `session/new` fails whenever MCP servers are passed.
 * - FAKE_SCRIPT: JSON steps for every prompt: a string is one message chunk,
 *   `{tool}` a tool call and `{thought}` a thought chunk. `{waitFor}` marks
 *   a blocked tool and waits for the named file or cancellation. `{react}`
 *   calls the reaction MCP tool and records its result. Later steps
 *   still run so tests can simulate late updates after a stop.
 *
 * Behaviour is chosen by words in the prompt text:
 * - PERMISSION: asks `session/request_permission` and replies with the outcome.
 * - CRASH: sends one chunk, then exits mid-turn.
 * - SLOW: waits up to 5 s, or until `session/cancel`.
 * - USAGE: reports `usage_update` (used 5000 of 200000) and turn `usage`.
 * - The fixed handoff prompt (starts with HANDOFF_MARKER): replies with a summary.
 * - Anything else: `reply <n> to: <last line>`, in two chunks, with a tool call.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";

const HANDOFF_MARKER = "fio handoff:";
const logFile = process.env.FAKE_AGENT_LOG;
const stateDir = process.env.FAKE_AGENT_STATE ?? "";
const canLoad = process.env.FAKE_AGENT_LOAD !== "0";
const codex:
  | { contexts?: number[]; usage?: acp.Usage | null; cost?: acp.Cost }[]
  | undefined = process.env.FAKE_CODEX && JSON.parse(process.env.FAKE_CODEX);

function record(method: string, params: unknown) {
  if (logFile)
    appendFileSync(
      logFile,
      `${JSON.stringify({ pid: process.pid, method, params })}\n`,
    );
}

function quotaOn(phase: string) {
  if (process.env.FAKE_QUOTA_ON === phase)
    throw new acp.RequestError(-32003, "synthetic-diagnostic", {
      detail: "synthetic-payload",
    });
}

interface SessionState {
  id: string;
  turns: number;
}

const sessions = new Map<string, SessionState>();
let filesServer: acp.McpServerStdio | undefined;
let webServer: acp.McpServerStdio | undefined;
let teamServer: acp.McpServerStdio | undefined;
let reactionServer: acp.McpServerStdio | undefined;
const probes = new Map<string, acp.McpServer[]>();
const cancels = new Map<string, AbortController>();

function sessionFile(id: string) {
  return join(stateDir, `${id}.json`);
}

function save(session: SessionState) {
  if (!stateDir) return;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(sessionFile(session.id), JSON.stringify(session));
}

function load(id: string): SessionState | undefined {
  if (!stateDir) return undefined;
  try {
    return JSON.parse(readFileSync(sessionFile(id), "utf8")) as SessionState;
  } catch {
    return undefined;
  }
}

function textOf(prompt: acp.ContentBlock[]) {
  return prompt
    .map((block) => (block.type === "text" ? block.text : `<${block.type}>`))
    .join("\n");
}

const optionMode = process.env.FAKE_OPTIONS;
const modeProtocol = process.env.FAKE_AGY_MODE;
let mode = "default";
const modeIds =
  process.env.FAKE_SESSION_MODES?.split(",") ??
  (modeProtocol === "unavailable"
    ? ["default"]
    : modeProtocol === "agy-1.5.30" || modeProtocol === "agy-1.5.30-legacy"
      ? ["default", "accept-edits", "plan"]
      : modeProtocol === "devin"
        ? ["accept-edits", "smart", "ask", "plan", "bypass"]
        : modeProtocol === "no-default"
          ? ["accept-edits", "plan"]
          : ["default", "auto"]);
const usesModeConfig =
  modeProtocol === "config" ||
  modeProtocol === "agy-1.5.30" ||
  modeProtocol === "devin" ||
  modeProtocol === "no-default";
if (modeProtocol === "no-default" || modeProtocol === "devin")
  mode = "accept-edits";
function modeOptions() {
  const modes =
    modeProtocol && modeProtocol !== "config"
      ? {
          currentModeId: mode,
          availableModes: modeIds.map((id) => ({ id, name: id })),
        }
      : undefined;
  const config = configOptions();
  if (usesModeConfig)
    config.push({
      id: "mode",
      category: "mode",
      type: "select",
      name: "Mode",
      currentValue: mode,
      options: modeIds.map((value) => ({ value, name: value })),
    });
  return { modes, configOptions: config };
}
let model = "tiny";
let effort = "low";
function configOptions(): acp.SessionConfigOption[] {
  if (!optionMode || optionMode === "none") return [];
  const values = (...ids: string[]) =>
    ids.map((value) => ({ value, name: value }));
  const models = values("tiny", "deep");
  if (optionMode === "many") {
    models[1].name = "Deep reasoning";
    for (let i = 1; i <= 10; i++)
      models.push({
        value: `provider/${"long-".repeat(16)}${i}`,
        name: `Model ${i}`,
      });
  }
  if (optionMode === "mode")
    return [
      {
        id: "model",
        category: "mode",
        type: "select",
        name: "Permissions",
        currentValue: "safe",
        options: values("safe", "deep"),
      },
    ];
  return [
    {
      id: "unsafe",
      category: "mode",
      type: "select",
      name: "Permissions",
      currentValue: "safe",
      options: values("safe", "autopilot"),
    },
    {
      id: "engine",
      category: "model",
      name: "Engine",
      type: "select",
      currentValue: model,
      options: [{ group: "test", name: "Test", options: models }],
    },
    {
      id: "reasoning",
      category: "thought_level",
      name: "Reasoning",
      type: "select",
      currentValue: effort,
      options:
        model === "deep" && optionMode !== "limited"
          ? values("low", "high")
          : values("low"),
    },
  ];
}

const app = acp
  .agent({ name: "fake-agent" })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    record("initialize", params);
    quotaOn("initialize");
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: canLoad,
        mcpCapabilities: { http: process.env.FAKE_HTTP === "1" },
        promptCapabilities: { image: true, audio: false },
      },
      agentInfo: process.env.FAKE_AGENT_INFO
        ? {
            name: process.env.FAKE_AGENT_INFO.slice(
              0,
              process.env.FAKE_AGENT_INFO.lastIndexOf("@"),
            ),
            version: process.env.FAKE_AGENT_INFO.split("@").at(-1)!,
          }
        : codex
          ? { name: "@agentclientprotocol/codex-acp", version: "2.14.1" }
          : { name: "fake-agent", version: "1.0.0" },
    };
  })
  .onRequest(acp.methods.agent.session.new, async ({ params, client }) => {
    record("session/new", params);
    quotaOn("session/new");
    if (process.env.FAKE_AUTH_REQUIRED === "1")
      throw new acp.RequestError(-32000, "Authentication synthetic-secret");
    if (process.env.FAKE_REJECT_MCP === "1" && params.mcpServers.length)
      throw new acp.RequestError(-32602, "bad mcp synthetic-secret");
    filesServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio => s.name === "fio-files" && "command" in s,
    );
    webServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio => s.name === "fio-web" && "command" in s,
    );
    teamServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio => s.name === "fio-team" && "command" in s,
    );
    reactionServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio =>
        s.name === "fio-reactions" && "command" in s,
    );
    model = "tiny";
    effort = "low";
    const id = `s-${process.pid}-${sessions.size + 1}-${Date.now() % 100000}`;
    if (process.env.FAKE_PROBE_PERMISSION === "1") {
      const result = await client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: id,
          toolCall: { toolCallId: "probe", title: "Unexpected permission" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      );
      record("probe/permission", result.outcome);
    }
    const session = { id, turns: 0 };
    if (process.env.FAKE_PROBE_MCP) probes.set(id, params.mcpServers);
    sessions.set(id, session);
    save(session);
    return { sessionId: id, ...modeOptions() };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    record("session/load", params);
    quotaOn("session/load");
    filesServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio => s.name === "fio-files" && "command" in s,
    );
    teamServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio => s.name === "fio-team" && "command" in s,
    );
    reactionServer = params.mcpServers.find(
      (s): s is acp.McpServerStdio =>
        s.name === "fio-reactions" && "command" in s,
    );
    if (sessions.has(params.sessionId))
      throw new acp.RequestError(-32602, "Already loaded");
    const session = load(params.sessionId);
    if (!session) throw new acp.RequestError(-32002, "Resource not found");
    if (process.env.FAKE_PROBE_MCP) probes.set(session.id, params.mcpServers);
    sessions.set(session.id, session);
    // Real agents replay history while loading; fio must not treat it as a reply.
    if (codex)
      await client.notify(acp.methods.client.session.update, {
        sessionId: session.id,
        update: { sessionUpdate: "usage_update", used: 99999, size: 200000 },
      });
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "REPLAYED HISTORY" },
      },
    });
    return modeOptions();
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    record("session/set_mode", params);
    if (
      !modeProtocol ||
      !modeIds.includes(params.modeId) ||
      !sessions.has(params.sessionId)
    )
      throw new acp.RequestError(-32602, "bad mode");
    mode = params.modeId;
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    record("session/set_config_option", params);
    quotaOn("session/set_config_option");
    if (
      optionMode === "reject" ||
      (optionMode === "reject-effort" && params.configId === "reasoning") ||
      typeof params.value !== "string" ||
      !sessions.has(params.sessionId)
    )
      throw new acp.RequestError(-32602, "bad option");
    if (usesModeConfig && params.configId === "mode") {
      if (!modeIds.includes(params.value))
        throw new acp.RequestError(-32602, "bad mode");
      mode = params.value;
    } else if (optionMode !== "ignore") {
      if (params.configId === "engine") model = params.value;
      else if (params.configId === "reasoning") effort = params.value;
      else throw new acp.RequestError(-32602, "bad id");
    }
    return { configOptions: modeOptions().configOptions };
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    record("session/cancel", params);
    cancels.get(params.sessionId)?.abort();
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    record("session/prompt", params);
    const session = sessions.get(params.sessionId);
    if (!session) throw new acp.RequestError(-32002, "Resource not found");
    session.turns += 1;
    save(session);
    if (process.env.FAKE_ERROR === "1") {
      console.error("synthetic-secret");
      throw new acp.RequestError(-32602, "synthetic-secret");
    }
    const text = textOf(params.prompt);
    if (text.startsWith(HANDOFF_MARKER)) quotaOn("handoff");
    const sessionId = session.id;
    const say = (chunk: string) =>
      client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      });
    const cancel = new AbortController();
    cancels.set(sessionId, cancel);
    try {
      if (
        modeProtocol === "agy-1.5.30" &&
        /AGY CONFIG (REFRESH|CHANGE)$/.test(text)
      ) {
        if (text.endsWith("CHANGE")) effort = "high";
        await client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: modeOptions().configOptions,
          },
        });
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_UPDATES) {
        for (const update of JSON.parse(
          process.env.FAKE_UPDATES,
        ) as acp.SessionUpdate[])
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update,
          });
        return {
          stopReason: process.env.FAKE_INCOMPLETE ? "max_tokens" : "end_turn",
        };
      }
      if (process.env.FAKE_SCRIPT) {
        // Strings are message chunks, sent exactly; objects are other updates.
        for (const step of JSON.parse(process.env.FAKE_SCRIPT) as (
          | string
          | {
              tool?: string;
              update?: acp.SessionUpdate;
              thought?: string;
              compact?: string;
              waitFor?: string;
              stop?: acp.StopReason;
              fail?:
                boolean | { code: number; message: string; data?: unknown };
              react?: Record<string, unknown>;
              reactInBackground?: boolean;
            }
        )[]) {
          if (typeof step === "string") await say(step);
          else if (step.stop) return { stopReason: step.stop };
          else if (step.fail)
            throw step.fail === true
              ? new acp.RequestError(-32602, "synthetic-secret")
              : new acp.RequestError(
                  step.fail.code,
                  step.fail.message,
                  step.fail.data,
                );
          else if (step.waitFor) {
            writeFileSync(step.waitFor + ".blocked", "");
            while (!existsSync(step.waitFor) && !cancel.signal.aborted)
              await new Promise((resolve) => setTimeout(resolve, 10));
          } else if (step.react) {
            if (!reactionServer) {
              record("reaction/result", { isError: true });
              continue;
            }
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "script-react",
                title: "mcp__fio-reactions__react",
                kind: "other",
                status: "in_progress",
              },
            });
            const { Client } =
              await import("@modelcontextprotocol/sdk/client/index.js");
            const { StdioClientTransport } =
              await import("@modelcontextprotocol/sdk/client/stdio.js");
            const mcp = new Client({ name: "reaction-fixture", version: "1" });
            let background = false;
            try {
              await mcp.connect(
                new StdioClientTransport({
                  command: reactionServer.command,
                  args: reactionServer.args,
                  env: Object.fromEntries(
                    reactionServer.env.map(({ name, value }) => [name, value]),
                  ),
                }),
              );
              const [tool] = (await mcp.listTools()).tools;
              if (tool?.name !== "react") throw new Error("Missing react tool");
              record("reaction/tool", { description: tool.description });
              const call = mcp.callTool({
                name: tool.name,
                arguments: step.react,
              });
              if (step.reactInBackground) {
                background = true;
                void call.catch(() => undefined).finally(() => mcp.close());
              } else record("reaction/result", await call);
            } finally {
              if (!background) await mcp.close();
            }
          } else if (step.update)
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: step.update,
            });
          else if (step.compact)
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: "compaction_update",
                compactionId: "c",
                status: step.compact,
              },
            });
          else if (step.tool)
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: `script-${step.tool}`,
                title: step.tool,
                kind: "read",
                status: "in_progress",
              },
            });
          else
            await client.notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: step.thought ?? "" },
              },
            });
        }
        if (!process.env.FAKE_WAIT_PERMISSION)
          return { stopReason: "end_turn" };
      }
      if (
        !text.startsWith(HANDOFF_MARKER) &&
        process.env.FAKE_ANSWER_FILE &&
        existsSync(process.env.FAKE_ANSWER_FILE)
      ) {
        await say(readFileSync(process.env.FAKE_ANSWER_FILE, "utf8"));
        return {
          stopReason: existsSync(process.env.FAKE_ANSWER_FILE + ".interrupted")
            ? "max_tokens"
            : "end_turn",
        };
      }
      if (process.env.FAKE_PROBE_MCP && !text.startsWith(HANDOFF_MARKER)) {
        const { Client } =
          await import("@modelcontextprotocol/sdk/client/index.js");
        const { StdioClientTransport } =
          await import("@modelcontextprotocol/sdk/client/stdio.js");
        for (const spec of probes.get(sessionId) ?? []) {
          if (!("command" in spec) || spec.name.startsWith("fio-")) continue;
          const mcp = new Client({ name: "fixture", version: "1" });
          try {
            await mcp.connect(
              new StdioClientTransport({
                command: spec.command,
                args: spec.args,
                env: Object.fromEntries(
                  spec.env.map(({ name, value }) => [name, value]),
                ),
              }),
            );
            const [tool] = (await mcp.listTools()).tools;
            const result = await mcp.callTool({
              name: tool.name,
              arguments: { nonce: "test" },
            });
            record("probe/result", result);
          } finally {
            await mcp.close();
          }
        }
      }
      if (process.env.FAKE_RESPONSE !== undefined) {
        await say(process.env.FAKE_RESPONSE);
        return {
          stopReason: process.env.FAKE_INCOMPLETE ? "max_tokens" : "end_turn",
        };
      }
      const teamInput = text
        .split("\n")
        .at(-1)
        ?.match(/^TEAM_TEST: (.+)$/);
      if (teamInput) {
        if (!teamServer) {
          await say("no team tool");
          return { stopReason: "end_turn" };
        }
        const { Client } =
          await import("@modelcontextprotocol/sdk/client/index.js");
        const { StdioClientTransport } =
          await import("@modelcontextprotocol/sdk/client/stdio.js");
        const mcp = new Client({ name: "team-fixture", version: "1" });
        try {
          await mcp.connect(
            new StdioClientTransport({
              command: teamServer.command,
              args: teamServer.args,
            }),
          );
          const [team] = (await mcp.listTools()).tools;
          for (const input of JSON.parse(teamInput[1])) {
            const result = await mcp.callTool({
              name: team.name,
              arguments: input,
            });
            const content = result.content as Array<{
              type: string;
              text: string;
            }>;
            await say(content[0].text + "\n");
          }
        } finally {
          await mcp.close();
        }
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_FILES) {
        if (!filesServer) {
          await say("no file server");
          return { stopReason: "end_turn" };
        }
        const { Client } =
          await import("@modelcontextprotocol/sdk/client/index.js");
        const { StdioClientTransport } =
          await import("@modelcontextprotocol/sdk/client/stdio.js");
        const mcp = new Client({ name: "files-fixture", version: "1" });
        try {
          await mcp.connect(
            new StdioClientTransport({
              command: filesServer.command,
              args: filesServer.args,
              env: Object.fromEntries(
                filesServer.env.map(({ name, value }) => [name, value]),
              ),
            }),
          );
          record("files/tools", await mcp.listTools());
          for (const args of JSON.parse(process.env.FAKE_FILES))
            record(
              "files/result",
              await mcp.callTool({
                name: "send_file",
                arguments: {
                  turn: /fio send_file turn: ([a-f0-9-]+)/.exec(text)?.[1],
                  ...args,
                },
              }),
            );
          await say("files finished");
        } finally {
          await mcp.close();
        }
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_WEB) {
        if (
          !webServer ||
          webServer.env.length ||
          process.env.ACCIDENT ||
          process.env.BRAVE_API_KEY
        )
          throw new Error("Missing or unsafe web server");
        const { Client } =
          await import("@modelcontextprotocol/sdk/client/index.js");
        const { StdioClientTransport } =
          await import("@modelcontextprotocol/sdk/client/stdio.js");
        const mcp = new Client({ name: "fixture", version: "1" });
        try {
          await mcp.connect(
            new StdioClientTransport({
              command: webServer.command,
              args: webServer.args,
            }),
          );
          for (const tool of (await mcp.listTools()).tools) {
            const args =
              tool.name === "web_search"
                ? { query: process.env.FAKE_WEB }
                : { url: "https://example.org/" };
            const response = await mcp.callTool({
              name: tool.name,
              arguments: args,
            });
            await say(JSON.stringify(response.content));
          }
        } finally {
          await mcp.close();
        }
        return { stopReason: "end_turn" };
      }
      if (codex) {
        const response = codex[session.turns - 1]!;
        for (const used of response.contexts ?? [])
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: "usage_update",
              used,
              size: 200000,
              cost: response.cost,
            },
          });
        await say("synthetic response");
        return { stopReason: "end_turn", usage: response.usage };
      }
      if (process.env.FAKE_TOOL_FREE) {
        await say("ok");
        return { stopReason: "end_turn" };
      }
      if (text.startsWith(HANDOFF_MARKER)) {
        await say(`SUMMARY of ${sessionId}: user likes tests.`);
        return { stopReason: "end_turn" };
      }
      if (text.includes("CRASH")) {
        await say("partial ");
        setTimeout(() => process.exit(3), 20);
        await new Promise(() => {});
      }
      if (text.includes("AGY READ")) {
        for (let i = 0; i < (mode === "auto" ? 1 : 11); i++) {
          const response = await client.request(
            acp.methods.client.session.requestPermission,
            {
              sessionId,
              toolCall: {
                toolCallId: `read-${i}`,
                title:
                  i === 0
                    ? "Read a protected file"
                    : `Run read-only command ${i}`,
                kind: i === 0 ? "read" : "execute",
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            },
          );
          if (response.outcome.outcome === "cancelled")
            return { stopReason: "cancelled" };
        }
        await say("Read finished");
        return { stopReason: "end_turn" };
      }
      if (text.includes("PERMISSION") || process.env.FAKE_WAIT_PERMISSION) {
        const omitTitle = process.env.FAKE_PERMISSION_OMIT_TITLE === "1";
        if (omitTitle) {
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-1",
              title: process.env.FAKE_PERMISSION_TITLE ?? "Run `rm -rf build`",
              kind: "execute",
              status: "pending",
            },
          });
        }
        const response = await client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId,
            toolCall: omitTitle
              ? { toolCallId: "call-1" }
              : {
                  toolCallId: "call-1",
                  title:
                    process.env.FAKE_PERMISSION_TITLE ?? "Run `rm -rf build`",
                  kind: "execute",
                },
            options: [
              { optionId: "allow", name: "Allow once", kind: "allow_once" },
              {
                optionId: "always",
                name: "Always allow",
                kind: "allow_always",
              },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          },
        );
        const outcome =
          response.outcome.outcome === "selected"
            ? `selected ${response.outcome.optionId}`
            : "cancelled";
        if (outcome === "cancelled") return { stopReason: "cancelled" };
        await say(`permission: ${outcome}`);
        return { stopReason: "end_turn" };
      }
      if (text.includes("SLOW")) {
        if (process.env.FAKE_SLOW_TOOL)
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "slow",
              kind: "execute",
              title: "synthetic-secret",
              status: "in_progress",
            },
          });
        const stopped = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          cancel.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        if (stopped) return { stopReason: "cancelled" };
        await say("slow done");
        return { stopReason: "end_turn" };
      }
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `t${session.turns}`,
          title: "Reading files",
          kind: "read",
          status: "completed",
        },
      });
      const last = text.trim().split("\n").at(-1) ?? "";
      await say(`reply ${session.turns} `);
      await say(`to: ${last}`);
      if (text.includes("USAGE")) {
        await client.notify(acp.methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 5000, size: 200000 },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234 },
        };
      }
      return { stopReason: "end_turn" };
    } finally {
      cancels.delete(sessionId);
    }
  });

const connection = app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
await connection.closed;
process.exit(0);
