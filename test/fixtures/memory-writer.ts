import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { fakeBot, harness } from "../helpers.js";
const dir = process.argv[2]!;
const bot = fakeBot(dir);
bot.agent.args = [
  ...bot.agent.args.slice(0, -1),
  fileURLToPath(new URL("./memory-agent.ts", import.meta.url)),
];
const first = await harness(dir, bot);
try {
  for (const text of [
    "Prefiro café com açúcar.",
    "Correção: Prefiro café sem açúcar.",
    "Prefiro respostas curtas.",
    "/new",
  ]) {
    await first.channel.push(text);
    await first.relay.idle();
  }
  assert.ok(
    first.logs.some((line) => line.includes("rotated without a handoff")),
    JSON.stringify(first.logs),
  );
} finally {
  await first.close();
}
