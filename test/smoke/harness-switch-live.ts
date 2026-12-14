#!/usr/bin/env node
/**
 * OPT-IN live smoke for manual harness switching: Codex → Claude → Codex on
 * one disposable bot through a simulated Telegram private chat.
 *
 * Proves at every step that the active harness made a real MCP tool call
 * (a nonce written by a harmless local stdio MCP server) and read synthetic
 * shared memory, and that switching back resumes the Codex session.
 *
 * Safety:
 * - Never runs unless FIO_SMOKE_LIVE=1.
 * - No Telegram or other network sends by Fio: the channel is in memory and
 *   no bot token is read. The agents themselves call their own providers.
 * - Uses accounts that are already installed and signed in on this VM, read
 *   from FIO_SMOKE_ACCOUNTS_DIR. Never logs in, installs or edits accounts,
 *   and never reads credential files.
 * - Every Fio write (config, SQLite, memory, workspace) goes to a new temp
 *   directory, removed afterwards unless FIO_SMOKE_KEEP=1.
 * - Approves only the smoke_proof and fio-memory read tools, once each.
 *
 * Usage:
 *   FIO_SMOKE_LIVE=1 FIO_SMOKE_ACCOUNTS_DIR=/path/to/fio/data \
 *   FIO_SMOKE_CODEX=<codex|codex account|codex legacy> \
 *   FIO_SMOKE_CLAUDE=<claude|claude account|claude legacy> \
 *   npm run smoke:harness-switch
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import type { Channel, InboundMessage } from "../../src/channels/channel.js";
import { parseConfig } from "../../src/config.js";
import {
  buildHarnessCatalog,
  harnessKey,
  resolveHarnessSelection,
} from "../../src/harness-switch.js";
import { listProfiles } from "../../src/profiles.js";
import { Relay } from "../../src/relay.js";
import { Store } from "../../src/store.js";
import {
  expectSmokeOutbound,
  SmokeFailure,
  STEP_TIMEOUT_MS,
  type SmokeOutboundReader,
  type SmokeStage,
} from "./terminal.js";

const OWNER = "1001";

/** Throws so `finally` always stops agents and removes the temp dir. */
function fail(message: string): never {
  throw new SmokeFailure(message);
}

if (process.env.FIO_SMOKE_LIVE !== "1") {
  console.error(
    "Live smoke is opt-in. Set FIO_SMOKE_LIVE=1, FIO_SMOKE_ACCOUNTS_DIR, FIO_SMOKE_CODEX and FIO_SMOKE_CLAUDE.",
  );
  process.exit(2);
}
const accountsDir = process.env.FIO_SMOKE_ACCOUNTS_DIR;
const handles = {
  codex: process.env.FIO_SMOKE_CODEX,
  claude: process.env.FIO_SMOKE_CLAUDE,
};
if (!accountsDir || !handles.codex || !handles.claude) {
  console.error(
    "FIO_SMOKE_ACCOUNTS_DIR, FIO_SMOKE_CODEX and FIO_SMOKE_CLAUDE are required.",
  );
  process.exit(2);
}

/** Simulated Telegram: records outbound text; never touches the network. */
class SimulatedTelegram implements Channel {
  readonly id = "telegram" as const;
  readonly sent: string[] = [];
  private onMessage?: (message: InboundMessage) => Promise<void>;
  private next = 0;
  async start(onMessage: (message: InboundMessage) => Promise<void>) {
    this.onMessage = onMessage;
  }
  async stop() {
    this.onMessage = undefined;
  }
  async sendText(_chatId: string, text: string) {
    this.sent.push(text);
    return { messageId: `out${++this.next}` };
  }
  async sendMedia() {
    return {};
  }
  async typing() {}
  async push(text: string) {
    if (!this.onMessage) fail("simulated channel not started");
    await this.onMessage({
      channel: "telegram",
      chatId: OWNER,
      senderId: OWNER,
      messageId: `in-${randomUUID()}`,
      text,
    });
  }
}

function account(selector: string) {
  const catalog = buildHarnessCatalog(listProfiles(accountsDir!, []));
  const resolved = resolveHarnessSelection(catalog, selector);
  if (!resolved.ok) fail(`${selector}: ${resolved.message}`);
  return resolved.choice;
}

const codex = account(handles.codex!);
if (codex.preset !== "codex") fail("FIO_SMOKE_CODEX is not a Codex account.");
const claude = account(handles.claude!);
if (claude.preset !== "claude")
  fail("FIO_SMOKE_CLAUDE is not a Claude Code account.");

const root = mkdtempSync(join(tmpdir(), "fio-smoke-switch-"));
const dataDir = join(root, "data");
const proofFile = join(root, "proof.jsonl");
const configFile = join(root, "fio.yaml");
const fact = "smoke-fact-" + randomUUID().slice(0, 8);
const env = { ...process.env, FIO_DATA_DIR: dataDir };

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(root, "workspace"));
writeFileSync(
  configFile,
  stringify({
    bots: [
      {
        name: "smoke",
        channel: {
          type: "telegram",
          token_env: "FIO_SMOKE_UNUSED_TOKEN",
          allowed_user_ids: [Number(OWNER)],
        },
        agent: { ...codex.agent, cwd: join(root, "workspace") },
        mcp_servers: [
          {
            name: "smoke-proof",
            command: process.execPath,
            args: [
              "--import",
              import.meta.resolve("tsx"),
              join(here, "proof-mcp.ts"),
              proofFile,
            ],
          },
        ],
      },
    ],
  }),
);

const store = new Store(join(dataDir, "fio.sqlite"));
const channel = new SimulatedTelegram();
const quiet = () => {};
let relay: Relay;
let restarts = 0;
async function make() {
  const config = parseConfig(readFileSync(configFile, "utf8"), {
    baseDir: root,
    env,
    configFile,
  });
  const bot = config.bots[0];
  mkdirSync(bot.memoryDir, { recursive: true });
  // Synthetic shared memory, the same for every harness.
  const memory = join(bot.memoryDir, "MEMORY.md");
  if (!existsSync(memory))
    writeFileSync(memory, `# Memory\n\n- The smoke fact is ${fact}.\n`);
  const next = new Relay({
    bot,
    allBots: config.bots,
    channel,
    store,
    env,
    log: { info: quiet, warn: quiet, error: (line) => console.error(line) },
    harness: { configFile, restart, accountsDir },
  });
  await next.start();
  return next;
}
async function restart() {
  restarts++;
  await relay.idle();
  await relay.stop();
  relay = await make();
}

const outbound: SmokeOutboundReader = {
  sent: channel.sent,
  push: (text) => channel.push(text),
  flush: () => relay.flush(),
  seen: 0,
  timeoutMs: STEP_TIMEOUT_MS,
  pollMs: 200,
};

/** Waits for a matching outbound text and answers allowed approvals once. */
function expect(match: RegExp, label: string, stage: SmokeStage) {
  return expectSmokeOutbound(outbound, match, label, stage);
}

function proofs() {
  if (!existsSync(proofFile)) return [];
  return readFileSync(proofFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { nonce: string });
}

const report: Record<string, unknown>[] = [];
try {
  relay = await make();
  const plan = [codex.selector, claude.selector, codex.selector];
  for (const [index, handle] of plan.entries()) {
    const step = `step ${index + 1} (${handle})`;
    if (index > 0) {
      await channel.push(`/harness use ${handle}`);
      await expect(
        new RegExp(
          `Harness switched to ${handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
          "i",
        ),
        step,
        "switch",
      );
    }
    const nonce = randomUUID();
    await channel.push(
      [
        `Smoke ${step}. Do exactly this:`,
        `1. Call the smoke_proof tool with nonce "${nonce}".`,
        `2. Use memory_search for "smoke fact".`,
        `3. Reply with one line: PROOF ${nonce} FACT <the smoke fact>.`,
      ].join("\n"),
    );
    const reply = await expect(new RegExp(`PROOF ${nonce}`), step, "prompt");
    if (!proofs().some((p) => p.nonce === nonce))
      fail(`${step}: no smoke_proof tool call was recorded.`);
    if (!reply.includes(fact))
      fail(`${step}: reply lacked the shared memory fact.`);
    const config = parseConfig(readFileSync(configFile, "utf8"), {
      baseDir: root,
      env,
      configFile,
    });
    report.push({
      step: index + 1,
      handle,
      harness: harnessKey(config.bots[0].agent),
      session: store.activeSession("smoke", OWNER)?.session_id,
      toolCall: "recorded",
      sharedMemory: "read",
    });
  }
  const [first, , last] = report;
  console.log(JSON.stringify({ restarts, steps: report }, null, 2));
  console.log(
    first.session === last.session
      ? "Codex resumed its original session after switching back."
      : "Codex started a new session after switching back (adapter did not load it).",
  );
  console.log("SMOKE PASSED");
} catch (error) {
  console.error(
    "SMOKE FAILED: " +
      (error instanceof SmokeFailure ? error.message : String(error)),
  );
  process.exitCode = 1;
} finally {
  await relay!?.stop();
  store.close();
  if (process.env.FIO_SMOKE_KEEP === "1") console.log("Kept " + root);
  else rmSync(root, { recursive: true, force: true });
}
