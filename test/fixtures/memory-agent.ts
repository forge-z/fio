// Stateless ACP writer: records prompts only. No tool calls, summaries or session loading.
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";
const app = acp
  .agent({ name: "memory-writer" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "memory-writer", version: "1" },
  }))
  .onRequest(acp.methods.agent.session.new, () => ({ sessionId: "writer" }))
  .onRequest(acp.methods.agent.session.prompt, ({ params }) => {
    appendFileSync(
      process.env.FAKE_AGENT_LOG!,
      JSON.stringify({ pid: process.pid, method: "session/prompt", params }) +
        String.fromCharCode(10),
    );
    return { stopReason: "end_turn" };
  });
const connection = app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
await connection.closed;
process.exit(0);
