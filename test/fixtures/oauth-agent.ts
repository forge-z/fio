// A native session retains both its history and the HTTP spec from session/new.
// Only method names and session IDs go to disk, never the MCP specs.
import * as acp from "@agentclientprotocol/sdk/unstable";
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

const sessionId = `native-${process.pid}`;
let marker: string | undefined;
let endpoint: URL;
let headers: Headers;
let id = 0;
function record(method: string, sessionId: string) {
  appendFileSync(
    process.env.FAKE_AGENT_LOG!,
    JSON.stringify({ pid: process.pid, method, params: { sessionId } }) + "\n",
  );
}

async function rpc(method: string, params: object) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const reply = await response.json();
  return reply.id === id && !!reply.result;
}

const app = acp
  .agent({ name: "oauth-fixture" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: process.env.FAKE_AGENT_LOAD === "1",
      mcpCapabilities: { http: true },
    },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    record("session/new", sessionId);
    marker = undefined;
    const spec = params.mcpServers.find((s) => s.name === "executor");
    if (!spec || !("type" in spec) || spec.type !== "http")
      throw new Error("Missing HTTP MCP");
    endpoint = new URL(spec.url);
    // Map the synthetic HTTPS resource to the local test server. Never dial out.
    if (endpoint.href === process.env.FAKE_RESOURCE)
      endpoint = new URL(
        endpoint.pathname + endpoint.search,
        process.env.FAKE_ORIGIN,
      );
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1")
      throw new Error("Non-local test endpoint");
    headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    for (const { name, value } of spec.headers) headers.set(name, value);
    return { sessionId };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    record("session/load", params.sessionId);
    throw new acp.RequestError(-32602, "Already loaded");
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    record("session/prompt", params.sessionId);
    if (params.sessionId !== sessionId) throw new Error("Unknown session");
    const text = params.prompt
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    const remembered = marker;
    marker = /remember (\w+)/.exec(text)?.[1] ?? marker;
    const listed = await rpc("tools/list", {});
    // The operation is known even if discovery fails. Probe each exactly once.
    const called = await rpc("tools/call", {
      name: "lookup",
      arguments: { marker: marker ?? "missing" },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `${remembered ?? "first"} ${listed && called ? "ok" : "denied"}`,
        },
      },
    });
    return { stopReason: "end_turn" };
  });

await app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
).closed;
