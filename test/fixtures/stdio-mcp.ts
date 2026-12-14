/** Fake stdio MCP server. See `mcp-fakes.ts` for the modes. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { answer } from "./mcp-fakes.js";

const mode = process.argv[2] ?? "ok";
const log = process.env.FAKE_MCP_LOG;

if (mode === "exit") {
  process.stderr.write(`fatal: token=${process.env.FAKE_SECRET ?? ""}\n`);
  process.exit(3);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message: { id?: unknown; method?: string } = {};
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (log && message.method) appendFileSync(log, message.method + "\n");
  if (mode === "hang") return;
  const reply = answer(message);
  if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
});
lines.on("close", () => process.exit(0));
