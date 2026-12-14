// Local ACP harness. Each turn reports the current contents of the bot workspace.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";

function record(method: string, params: unknown) {
  appendFileSync(
    process.env.FAKE_AGENT_LOG!,
    JSON.stringify({ pid: process.pid, method, params }) + "\n",
  );
}
const sessions = new Map<string, string>();
const app = acp
  .agent({ name: "briefing" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "briefing", version: "1" },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    record("session/new", params);
    const sessionId = randomUUID();
    sessions.set(sessionId, params.cwd);
    return { sessionId };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    record("session/prompt", params);
    const { sessionId } = params;
    const text = readFileSync(
      join(sessions.get(sessionId)!, "briefing.txt"),
      "utf8",
    );
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Briefing: " + text },
      },
    });
    return {
      stopReason: "end_turn",
      usage: { inputTokens: 16, outputTokens: 4, totalTokens: 20 },
    };
  });
const connection = app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
await connection.closed;
process.exit(0);
