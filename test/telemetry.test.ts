import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Usage } from "@agentclientprotocol/sdk/unstable";
import { WHATSAPP_AGENT_DEFAULTS } from "../src/channels/whatsapp-agent.js";
import { Store, turnColumns } from "../src/store.js";
import { telemetryReport, turnMetrics } from "../src/telemetry.js";
import {
  fakeBot,
  harness,
  prompts,
  readAgentLog,
  T0,
  TSX,
  withDir,
} from "./helpers.js";

const base = {
  bot: "test",
  chatId: "42",
  kind: "turn" as const,
  startedAt: T0,
  promptChars: 20,
  replyChars: 10,
  durationMs: 300,
};
const agentInfo = { name: "@agentclientprotocol/codex-acp", version: "2.14.1" };
const zero = {
  inputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

test("Codex ACP prompt responses survive resume, missing updates and a separate handoff", async () => {
  await withDir("fio-telemetry-", async (dir) => {
    // First prompt has two model requests. The second
    // brings thread total to 10126 but the response is already a delta of 9066.
    const script = [
      {
        contexts: [640, 420],
        usage: {
          inputTokens: 850,
          cachedReadTokens: 100,
          cachedWriteTokens: 50,
          outputTokens: 60,
          thoughtTokens: 15,
          totalTokens: 1060,
        },
      },
      {
        contexts: [9066],
        usage: {
          inputTokens: 900,
          cachedReadTokens: 8100,
          cachedWriteTokens: 0,
          outputTokens: 66,
          thoughtTokens: 14,
          totalTokens: 9066,
        },
      },
      {},
      { usage: null },
      {
        contexts: [1022],
        usage: {
          inputTokens: 100,
          cachedReadTokens: 900,
          cachedWriteTokens: 0,
          outputTokens: 22,
          thoughtTokens: 5,
          totalTokens: 1022,
        },
      },
    ];
    const h = await harness(
      dir,
      fakeBot(
        dir,
        {},
        {
          FAKE_AGENT_INFO: "@agentclientprotocol/codex-acp@2.16.1",
          FAKE_CODEX: JSON.stringify(script),
        },
      ),
    );
    const send = async (text: string) => {
      await h.channel.push(text);
      await h.relay.idle();
      return h.channel.texts().at(-1)!;
    };
    try {
      await send("cold");
      await send("warm");
      await send("no data");
      await h.relay.closeAgents();
      await send("history only");
      assert.ok(
        readAgentLog(dir).some((line) => line.method === "session/load"),
      );
      assert.deepEqual(
        h.store
          .all<{ context_used: number | null }>(
            "SELECT context_used FROM turns ORDER BY id",
          )
          .map((row) => row.context_used),
        [420, 9066, null, null],
      );
      assert.equal(h.store.activeSession("test", "42")?.context_used, 9066);
      await send("/new");
      const report = await send("/telemetry");
      assert.match(report, /this chat · last 24h/);
      assert.match(
        report,
        /Turns: 4 .*\nContext peak: 9066 of 200000 tokens \(2\/4\)/,
      );
      assert.match(report, /Usage: 2\/4 verified, 2 missing/);
      assert.deepEqual(
        h.store
          .all<{ usage_source: string }>(
            "SELECT DISTINCT usage_source FROM turns ORDER BY 1",
          )
          .map(({ usage_source }) => usage_source),
        ["codex-acp@2.16.1", "missing"],
      );
      assert.match(report, /input 1750 .*output 126 .*total 10126 /);
      assert.match(report, /Thought: 29 .*cache read: 8200 .*write: 50 /);
      assert.match(
        report,
        /82.00% \(8200\/10000 prompt tokens\) · matched 2\/4/,
      );
      assert.match(
        report,
        /Handoffs: 1 .*\nContext peak: 1022 .*\nUsage: 1\/1 verified/,
      );
      assert.match(report, /90.00% \(900\/1000 prompt tokens\)/);
      assert.match(report, /Combined: 5 .*\n.*\n.*\n.*total 11148 /);
      assert.match(report, /82.73% \(9100\/11000 prompt tokens\)/);
      assert.equal(prompts(dir).length, 5);
    } finally {
      await h.close();
    }
  });
});

test("unknown versions and cumulative counters are excluded, missing cache fields are never zeros", () => {
  const store = new Store(":memory:");
  try {
    const report = () => telemetryReport(store.db, "test", "42", 1, T0);
    const add = (usage: Usage, info = agentInfo) =>
      store.recordTurn({
        ...base,
        ...turnMetrics({
          agentInfo: info,
          usage,
          text: "",
          stopReason: "end_turn",
        }),
      });
    for (const totalTokens of [100, 300, 600])
      add(
        { ...zero, inputTokens: totalTokens, totalTokens },
        { ...agentInfo, version: "2.14.2" },
      );
    add({ ...zero }, { name: "codex", version: "2.14.1" });
    assert.match(report(), /4 unverified/);
    assert.match(report(), /Tokens: input unavailable/);
    add({ inputTokens: 500, outputTokens: 4, totalTokens: 504 });
    assert.match(report(), /cache read: unavailable, write: unavailable/);
    add(zero);
    assert.match(report(), /cache read: 0 \(1\/6\), write: 0 \(1\/6\)/);
    assert.match(report(), /Cache hit: unavailable/);
    add({ ...zero, inputTokens: 100, totalTokens: 100, cachedReadTokens: 75 }); // inconsistent
    add({
      inputTokens: 1000,
      totalTokens: 1500,
      outputTokens: 0,
      cachedReadTokens: 500,
    }); // no writes field
    add({ ...zero, inputTokens: 50, totalTokens: 50 });
    assert.match(
      report(),
      /Cache hit: 0\.00% \(0\/50 prompt tokens\) · matched 1\/9/,
    );
  } finally {
    store.close();
  }
});

test("relay limits telemetry to one private chat, bot and time window across channels", async () => {
  await withDir("fio-window-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      for (const extra of [
        { bot: "other" },
        { chatId: "84" },
        { startedAt: T0 + 1 },
        { startedAt: T0 - 3600001 },
      ])
        h.store.recordTurn({ ...base, ...extra, promptChars: 9999 });
      h.store.recordTurn({
        ...base,
        startedAt: T0 - 3600000,
        error: "private error",
        ...turnMetrics(),
      });
      await h.channel.push("/TELEMETRY@my_bot 1");
      await h.relay.idle();
      assert.match(
        h.channel.texts()[0]!,
        /Turns: 1 \(1 errors\) · prompt chars: 20/,
      );
      assert.doesNotMatch(h.channel.texts()[0]!, /private error|9999/);
      await h.relay.receive({
        channel: "telegram",
        chatId: "-10",
        senderId: "42",
        messageId: "group",
        text: "/telemetry",
      });
      await h.relay.idle();
      assert.equal(h.channel.sent.length, 1);
      for (const arg of [
        "0",
        "169",
        "-1",
        "1.5",
        "2 84",
        "--bot other",
        "1e2",
      ]) {
        await h.channel.push(`/telemetry ${arg}`);
        await h.relay.idle();
        assert.match(h.channel.texts().at(-1)!, /Usage: \/telemetry/);
      }
      for (const channel of [
        { type: "console" },
        { type: "whatsapp_agent", ...WHATSAPP_AGENT_DEFAULTS },
      ] as const) {
        const chatId = channel.type === "console" ? "console" : "user:42";
        const other = await harness(dir, fakeBot(dir, { channel }), {
          store: h.store,
        });
        try {
          await other.channel.push("/telemetry 168", chatId);
          await other.relay.idle();
          assert.equal(other.channel.sent.at(-1)?.chatId, chatId);
          assert.match(
            other.channel.texts().at(-1)!,
            /last 168h\n\nTurns: 0\n\nHandoffs: 0/,
          );
        } finally {
          await other.close();
        }
      }
      assert.equal(readAgentLog(dir).length, 0);
    } finally {
      await h.close();
    }
  });
});

test("one-bot CLI reads old and upgraded databases without migration or startup recovery", async () => {
  await withDir("fio-cli-", async (dir) => {
    const config = join(dir, "fio.yaml");
    writeFileSync(
      config,
      "bots:\n  - name: test\n    channel: {type: console}\n    agent: {command: unused}\n",
    );
    const file = join(dir, "fio.sqlite");
    const cli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          TSX,
          "src/main.ts",
          "telemetry",
          "--config",
          config,
          ...args,
        ],
        {
          env: { FIO_DATA_DIR: dir },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    const run = (...args: string[]) => {
      const result = cli("--bot", "test", ...args);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    assert.notEqual(cli("--bot", "test").status, 0);
    assert.equal(existsSync(file), false);
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE turns (id INTEGER PRIMARY KEY, bot TEXT, chat_id TEXT,
      session_id TEXT, kind TEXT, started_at INTEGER, duration_ms INTEGER, prompt_chars INTEGER,
      reply_chars INTEGER, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
      context_used INTEGER, context_size INTEGER, stop_reason TEXT, error TEXT)`);
    old
      .prepare(
        "INSERT INTO turns (bot,chat_id,kind,started_at,prompt_chars,input_tokens,context_used) VALUES ('test','42','turn',?,11,99999,4321)",
      )
      .run(Date.now());
    try {
      const legacy = run();
      assert.match(legacy, /last 24h/);
      assert.match(legacy, /1 legacy/);
      assert.match(legacy, /Legacy context peak: 4321 tokens \(may be stale\)/);
      assert.doesNotMatch(legacy, /99999/);
      assert.equal(turnColumns(old).has("usage_source"), false);
    } finally {
      old.close();
    }
    const store = new Store(file);
    try {
      for (const extra of [
        { chatId: "84" },
        { bot: "other" },
        { startedAt: Date.now() - 7200000 },
      ])
        store.recordTurn({
          ...base,
          startedAt: Date.now(),
          ...extra,
          ...turnMetrics(),
        });
      store.run(
        "INSERT INTO outbox (bot,chat_id,text,state,created_at,updated_at) VALUES ('test','42','hidden','sending',1,1)",
      );
      const report = run("--hours", "1");
      assert.match(report, /test, all chats · last 1h/);
      assert.match(report, /Turns: 2 .*prompt chars: 31/);
      assert.match(report, /1 missing, 0 unverified, 1 legacy/);
      assert.equal(
        store.get<{ state: string }>("SELECT state FROM outbox")?.state,
        "sending",
      );
      assert.equal(
        store.get<{ input_tokens: number }>(
          "SELECT input_tokens FROM turns WHERE id=1",
        )?.input_tokens,
        99999,
      );
      for (const args of [
        [],
        ["--bot", "other"],
        ["--bot", "test", "--hours"],
        ["--bot", "test", "--hours", "0"],
      ])
        assert.notEqual(cli(...args).status, 0);
    } finally {
      store.close();
    }
  });
});
