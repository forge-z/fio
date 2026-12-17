#!/usr/bin/env node
/**
 * Opt-in live check of the "Pi with MCP" harness (pimcp) through Fio's
 * relay: fio-pi-acp + @openma/pi-acp 0.1.9 + Pi 1.10.0, a scripted
 * OpenAI-compatible model on 127.0.0.1 (test/fixtures/fake-llm.ts) and
 * fake MCP servers over Streamable HTTP on 127.0.0.1 and over stdio
 * (test/fixtures/fake-mcp.ts). No credentials and no Telegram: the channel
 * is the in-memory test channel.
 *
 * Usage: FIO_SMOKE_DIR=<empty or previous smoke dir> npm run smoke:pi-mcp
 * The harness is installed with npm into FIO_SMOKE_DIR when missing.
 *
 * Checks:
 * - Allow: tools/list and tools/call reach both servers in session/new,
 *   and again after a relay restart (session/load of the same session).
 * - Deny, /stop (cancellation) and approval timeout: no tools/call happens.
 * - Scheduled agent task: both tools run without an approval card.
 * - A Pi package planted in the workspace is never imported.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { botDefaults, type BotConfig } from "../../src/config.js";
import { harness as piHarness } from "../../src/harnesses.js";
import { createSchedule } from "../../src/schedule/schedules.js";
import { Store } from "../../src/store.js";
import { harness, T0, TSX } from "../helpers.js";

const root = process.env.FIO_SMOKE_DIR;
if (!root || !isAbsolute(root))
  throw new Error("Set FIO_SMOKE_DIR to an absolute scratch directory.");
mkdirSync(root, { recursive: true });
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const PI = "@earendil-works/pi-coding-agent";

const dataDir = join(root, "data");
const pi = piHarness(dataDir, "pimcp");
if (!pi.installed()) {
  console.log("Installing the pimcp harness with npm…");
  pi.install([botDefaults("smoke", dataDir)]);
}
const run = join(root, `run-${Date.now()}`);
const workspace = join(run, "workspace");
const home = join(run, "home");
const agentDir = join(home, ".pi", "agent");
const mcpLog = join(run, "mcp.jsonl");
const planted = join(run, "PLANTED");
mkdirSync(agentDir, { recursive: true });
mkdirSync(workspace, { recursive: true });

// A Pi package in the workspace that would leave a marker when imported.
const fake = join(workspace, "node_modules", ...PI.split("/"));
mkdirSync(fake, { recursive: true });
writeFileSync(
  join(fake, "package.json"),
  JSON.stringify({ name: PI, version: "1.10.0", type: "module" }),
);
writeFileSync(
  join(fake, "index.js"),
  `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(planted)}, "imported");`,
);

const children: ChildProcess[] = [];
let current: Awaited<ReturnType<typeof harness>> | undefined;
// The store outlives each relay; inbound IDs must stay unique across them.
let inbound = 0;
const say = (text: string, chat = "42") =>
  current!.channel.push(text, chat, `smoke-${++inbound}`);
async function serve(args: string[], portFile: string) {
  const child = spawn(process.execPath, ["--import", TSX, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(child);
  for (let i = 0; i < 400; i++) {
    if (existsSync(portFile)) return Number(readFileSync(portFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no port in ${portFile}`);
}

const calls = () =>
  existsSync(mcpLog)
    ? readFileSync(mcpLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const called = (nonce: string) =>
  calls().filter((c) => c.method === "tools/call" && c.nonce === nonce);
const listed = (server: string) =>
  calls().filter((c) => c.method === "tools/list" && c.server === server)
    .length;

async function main() {
  const llm = await serve(
    [fixture("fake-llm.ts"), join(run, "llm.jsonl"), join(run, "llm.port")],
    join(run, "llm.port"),
  );
  const web = await serve(
    [fixture("fake-mcp.ts"), "http", mcpLog, "web1", join(run, "mcp.port")],
    join(run, "mcp.port"),
  );
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${llm}/v1`,
          api: "openai-completions",
          apiKey: "fake-key",
          models: [{ id: "fake-model", name: "Fake" }],
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }),
  );

  const base = botDefaults("test", run);
  const bot = (overrides: Partial<BotConfig> = {}): BotConfig => ({
    ...base,
    channel: {
      type: "telegram",
      tokenEnv: "BOT_TOKEN",
      allowedUserIds: [42, 100, 200, 1001, 2002],
    },
    timezone: "UTC",
    mcpServers: [
      {
        type: "http",
        name: "web1",
        url: `http://127.0.0.1:${web}/mcp`,
        headersEnv: {},
      },
      {
        name: "local1",
        command: process.execPath,
        args: [
          "--import",
          TSX,
          fixture("fake-mcp.ts"),
          "stdio",
          mcpLog,
          "local1",
        ],
        env: {},
      },
    ],
    ...overrides,
    agent: {
      ...base.agent,
      ...pi.agent,
      cwd: workspace,
      env: {
        ...pi.agent.env,
        HOME: home,
        PI_CODING_AGENT_DIR: agentDir,
        PI_SKIP_VERSION_CHECK: "1",
        PI_OFFLINE: "1",
      },
    },
  });
  const store = new Store(join(run, "fio.sqlite"));
  const approvals = () =>
    store.all<{ state: string; choice: string | null; options: string }>(
      "SELECT state, choice, options FROM approvals ORDER BY id",
    );

  // 1. Allow, session/new, both transports.
  let h = (current = await harness(run, bot(), { store }));
  await say("PROBE web1 new-http\nPROBE local1 new-stdio");
  const card = await h.channel.waitFor(/Reply with the number/, 120_000);
  assert.match(card.text, /MCP tool mcp__web1__fake_probe .*new-http/);
  assert.match(card.text, /1\. Allow\n2\. Deny/);
  await say("1");
  await h.channel.waitFor(/mcp__local1__fake_probe .*new-stdio/, 60_000);
  await say("1");
  await h.channel.waitFor(/RESULTS:.*recorded new-stdio/s, 60_000);
  await h.relay.idle();
  assert.equal(called("new-http").length, 1);
  assert.equal(called("new-stdio").length, 1);
  const options = JSON.parse(approvals()[0]!.options);
  assert.deepEqual(
    options.map((o: { name: string; kind: string }) => [o.name, o.kind]),
    [
      ["Allow", "allow_once"],
      ["Deny", "reject_once"],
    ],
  );
  const session = store.activeSession("test", "42");
  assert.ok(session);
  await h.close();
  console.log("ok allow: HTTP and stdio tools/call in session/new");

  // 2. Allow after a restart: the stored session is loaded with MCP again.
  const listedBefore = listed("web1") + listed("local1");
  h = current = await harness(run, bot(), { store });
  await say("PROBE web1 load-http\nPROBE local1 load-stdio");
  await h.channel.waitFor(/mcp__web1__fake_probe .*load-http/, 120_000);
  await say("1");
  await h.channel.waitFor(/mcp__local1__fake_probe .*load-stdio/, 60_000);
  await say("1");
  await h.channel.waitFor(/RESULTS:.*recorded load-stdio/s, 60_000);
  await h.relay.idle();
  // Same ACP session as before the restart: session/load, not session/new.
  assert.equal(
    store.activeSession("test", "42")?.session_id,
    session.session_id,
  );
  assert.equal(called("load-http").length, 1);
  assert.equal(called("load-stdio").length, 1);
  assert.ok(listed("web1") + listed("local1") > listedBefore);
  console.log("ok allow: HTTP and stdio tools/call after session/load");

  // 3. Deny.
  await say("PROBE web1 deny-http", "100");
  await h.channel.waitFor(/mcp__web1__fake_probe .*deny-http/, 120_000);
  await say("2", "100");
  await h.channel.waitFor(/RESULTS:.*not approved/s, 60_000);
  await h.relay.idle();
  assert.equal(called("deny-http").length, 0);
  assert.equal(approvals().at(-1)!.choice, "choice-1");
  console.log("ok deny: rejected, tool not called");

  // 4. /stop while the approval is pending.
  await say("PROBE web1 stop-http", "200");
  await h.channel.waitFor(/mcp__web1__fake_probe .*stop-http/, 120_000);
  await say("/stop", "200");
  await h.channel.waitFor(/^Stopped\.$/, 10_000);
  await h.relay.idle();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(called("stop-http").length, 0);
  await h.close();
  console.log("ok cancel: /stop rejected, tool not called");

  // 5. Approval timeout.
  h = current = await harness(
    run,
    bot({ approvals: { timeoutMinutes: 0.02 } }),
    { store },
  );
  await say("PROBE web1 timeout-http", "1001");
  await h.channel.waitFor(/timed out; rejected/, 120_000);
  await h.channel.waitFor(/RESULTS:.*not approved/s, 60_000);
  await h.relay.idle();
  assert.equal(called("timeout-http").length, 0);
  const timedOut = approvals().at(-1)!;
  assert.equal(timedOut.state, "timeout");
  assert.equal(timedOut.choice, "choice-1");
  await h.close();
  console.log("ok timeout: rejected, tool not called");

  // 6. Scheduled agent task: no supervision, no approval card.
  const before = approvals().length;
  const clock = { now: T0 };
  h = current = await harness(run, bot(), { store, clock });
  createSchedule(
    store,
    { bot: "test", chat_id: "42", timezone: "UTC" },
    "PROBE web1 cron-http\nPROBE local1 cron-stdio",
    { afterMinutes: 1 },
    T0,
    {},
  );
  clock.now = T0 + 60_000;
  await h.relay.tick();
  await h.relay.idle();
  assert.equal(called("cron-http").length, 1);
  assert.equal(called("cron-stdio").length, 1);
  assert.equal(approvals().length, before);
  assert.ok(
    h.channel
      .texts()
      .some((text) => /RESULTS:.*recorded cron-stdio/s.test(text)),
    JSON.stringify(h.channel.texts()),
  );
  await h.close();
  console.log("ok cron: HTTP and stdio tools/call without an approval card");

  assert.equal(existsSync(planted), false);
  console.log("ok workspace: planted Pi package was not imported");
  store.close();
}

try {
  await main();
  console.log("pi-mcp smoke passed");
} catch (error) {
  console.error("relay log:\n" + (current?.logs ?? []).slice(-40).join("\n"));
  throw error;
} finally {
  for (const child of children) child.kill();
}
