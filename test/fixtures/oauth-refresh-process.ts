import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startMcpOauthRefresh } from "../../src/agents/mcp.js";
import { checkMcpServers } from "../../src/agents/mcp-health.js";
import { readSecret } from "../../src/secrets.js";
import { answer } from "./mcp-fakes.js";

const [dir, ref, role] = process.argv.slice(2);
const saved = () => JSON.parse(readSecret(dir, ref)!);
const server = {
  type: "http" as const,
  name: "docs",
  url: saved().resource,
  headersEnv: {},
  bearerEnv: ref,
};
const oauth = {
  async lookupHost() {
    if (role === "cli")
      setImmediate(() => writeFileSync(join(dir, "contending"), ""));
    return [{ address: "93.184.216.34" }];
  },
  async fetchImpl(_url: unknown, init?: RequestInit) {
    const form = new URLSearchParams(String(init?.body));
    appendFileSync(join(dir, "posts"), form.get("refresh_token") + "\n");
    // Process death between dispatch and receiving a response. No cleanup runs.
    if (role === "crash") process.exit(17);
    if (role === "disconnect") throw new Error("response lost");
    if (role === "relay")
      while (!existsSync(join(dir, "release"))) await sleep(10);
    return Response.json({
      access_token: "synthetic-new",
      refresh_token: "synthetic-rotated",
      expires_in: 3600,
    });
  },
};
if (role === "cli" || role === "disconnect") {
  const [result] = await checkMcpServers([server], {
    botName: "bot",
    dataDir: dir,
    env: {},
    oauth,
    async fetch(_url, init) {
      if (
        new Headers(init?.headers).get("authorization") !==
        "Bearer synthetic-new"
      )
        return new Response(null, { status: 401 });
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const reply = answer(JSON.parse(String(init.body)));
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    },
  });
  writeFileSync(join(dir, "health"), result.health.state);
} else {
  const timer = startMcpOauthRefresh([server], dir, {
    ...oauth,
    botName: "bot",
  });
  while (saved().access !== "synthetic-new") await sleep(10);
  timer.stop();
}
