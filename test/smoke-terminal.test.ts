import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyTerminalOutbound,
  expectSmokeOutbound,
  SmokeFailure,
  STEP_TIMEOUT_MS,
  type SmokeOutboundReader,
} from "./smoke/terminal.js";

const SYNTHETIC_SECRET = "sk-synthetic-mcp-secret-9f8e7d6c5b4a";

function makeReader(sent: string[], options?: { timeoutMs?: number }) {
  let clock = 1_000;
  let sleeps = 0;
  let flushes = 0;
  const pushed: string[] = [];
  const reader: SmokeOutboundReader = {
    sent,
    seen: 0,
    timeoutMs: options?.timeoutMs ?? STEP_TIMEOUT_MS,
    pollMs: 200,
    now: () => clock,
    async push(text) {
      pushed.push(text);
    },
    async flush() {
      flushes++;
    },
    async sleep(ms) {
      sleeps++;
      clock += ms;
    },
  };
  return {
    reader,
    pushed,
    stats: () => ({ sleeps, flushes, clock }),
  };
}

test("observed relay turn failure stops immediately with fixed secret-free category and stage, without inferring quota", async () => {
  const relayText =
    "The agent could not run this turn (Agent prompt failed. Details withheld to protect MCP credentials.). It was not retried.";
  const { reader, stats } = makeReader([relayText]);

  await assert.rejects(
    () =>
      expectSmokeOutbound(
        reader,
        /PROOF 1111-2222/,
        "step 2 (claude legacy)",
        "prompt",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SmokeFailure);
      assert.equal(error.category, "turn_failed");
      assert.equal(error.stage, "prompt");
      assert.match(error.message, /step 2 \(claude legacy\)/);
      assert.match(error.message, /\[prompt\]/);
      assert.match(error.message, /turn_failed/);
      assert.ok(!error.message.includes("Agent prompt failed"));
      assert.ok(!error.message.includes("Details withheld"));
      assert.ok(!error.message.includes("The agent could not run this turn"));
      assert.doesNotMatch(error.message, /quota|rate.?limit|billing|credit/i);
      return true;
    },
  );
  assert.equal(stats().sleeps, 0);
  assert.equal(stats().flushes, 0);
});

test("terminal turn failure containing proof and synthetic secret fails before matching proof and never leaks text", async () => {
  const nonce = "abcd-1234";
  const relayText = `The agent could not run this turn (upstream error: ${SYNTHETIC_SECRET} PROOF ${nonce} FACT smoke-fact-9999). It was not retried.`;
  const { reader, stats } = makeReader([relayText]);

  await assert.rejects(
    () =>
      expectSmokeOutbound(
        reader,
        new RegExp(`PROOF ${nonce}`),
        "step 2 (claude legacy)",
        "prompt",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SmokeFailure);
      assert.equal(error.category, "turn_failed");
      assert.equal(error.stage, "prompt");
      assert.ok(!error.message.includes(SYNTHETIC_SECRET));
      assert.ok(!error.message.includes(nonce));
      assert.ok(!error.message.includes("upstream error"));
      assert.ok(!error.message.includes("smoke-fact-9999"));
      assert.doesNotMatch(error.message, /quota|rate.?limit|billing|credit/i);
      return true;
    },
  );
  assert.equal(stats().sleeps, 0);
});

test("relay agent crash stops immediately with fixed secret-free category and stage", async () => {
  const crashText =
    "The agent stopped unexpectedly. This turn failed and was not retried; send your message again if you still need it.";
  const { reader, stats } = makeReader([crashText]);

  await assert.rejects(
    () =>
      expectSmokeOutbound(
        reader,
        /PROOF 1111-2222/,
        "step 2 (claude legacy)",
        "prompt",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SmokeFailure);
      assert.equal(error.category, "agent_crashed");
      assert.equal(error.stage, "prompt");
      assert.match(error.message, /step 2 \(claude legacy\)/);
      assert.match(error.message, /\[prompt\]/);
      assert.match(error.message, /agent_crashed/);
      assert.ok(!error.message.includes("stopped unexpectedly"));
      assert.ok(!error.message.includes("send your message again"));
      return true;
    },
  );
  assert.equal(stats().sleeps, 0);
});

test("relay non-end_turn stop and empty reply fail terminally before matching proof without leaking secrets", async () => {
  const nonce = "efgh-5678";
  const cases = [
    "(The agent finished without a reply.)",
    `Partial reply ${SYNTHETIC_SECRET} PROOF ${nonce}\n\n(The agent stopped: refusal.)`,
  ];

  for (const text of cases) {
    const { reader, stats } = makeReader([text]);
    await assert.rejects(
      () =>
        expectSmokeOutbound(
          reader,
          new RegExp(`PROOF ${nonce}`),
          "step 2 (claude legacy)",
          "prompt",
        ),
      (error: unknown) => {
        assert.ok(error instanceof SmokeFailure);
        assert.equal(error.category, "turn_failed");
        assert.equal(error.stage, "prompt");
        assert.ok(!error.message.includes(SYNTHETIC_SECRET));
        assert.ok(!error.message.includes("Partial reply"));
        assert.ok(!error.message.includes("refusal"));
        assert.ok(!error.message.includes("without a reply"));
        return true;
      },
    );
    assert.equal(stats().sleeps, 0);
  }
});

test("switch refusals including multiword legacy handles stop immediately before matching switch confirmation without leaking raw text", async () => {
  const refusals = [
    `Harness claude legacy did not answer an authentication check in time. Authentication required for the Claude Code default account. ${SYNTHETIC_SECRET}`,
    `Harness claude legacy could not verify authentication. Harness switched to claude legacy ${SYNTHETIC_SECRET}`,
    "Harness claude legacy did not start. Check its installation in fio setup.",
    "Harness claude legacy exited during validation.",
    "Harness claude legacy did not answer in time.",
    "Harness claude legacy does not support HTTP MCP servers, which this bot uses. Remove them or choose another harness.",
    "Harness claude legacy could not open a session. Check its login and installation.",
    "Harness claude legacy rejected Fio's MCP servers (fio-memory and this bot's mcp_servers). Nothing was changed.",
    "Harness claude legacy failed while checking saved model choices.",
    "Harness codex work account could not open a session. Check its login and installation.",
    `Authentication required for Claude Code profile work. Run fio login work. ${SYNTHETIC_SECRET}`,
    "The bot is busy. Wait for running turns and tasks to finish, or use /stop, then retry.",
    "Harness switch failed. The previous configuration was kept.",
    "Harness command failed. Check the configuration.",
    "No named Claude Code account is configured. Create and sign in to one in fio setup, or use the explicit legacy path: claude legacy.",
    "Saved the switch to claude legacy, but the running Fio did not confirm the restart. Outcome unknown: check the Fio logs before retrying.",
  ];

  for (const text of refusals) {
    assert.equal(classifyTerminalOutbound(text), "switch_refused", text);
    const { reader, stats } = makeReader([text]);
    await assert.rejects(
      () =>
        expectSmokeOutbound(
          reader,
          /Harness switched to claude legacy/i,
          "step 2 (claude legacy)",
          "switch",
        ),
      (error: unknown) => {
        assert.ok(error instanceof SmokeFailure);
        assert.equal(error.category, "switch_refused");
        assert.equal(error.stage, "switch");
        assert.match(error.message, /step 2 \(claude legacy\)/);
        assert.match(error.message, /\[switch\]/);
        assert.match(error.message, /switch_refused/);
        assert.ok(!error.message.includes(SYNTHETIC_SECRET));
        assert.ok(!error.message.includes("Authentication required"));
        assert.ok(!error.message.includes("Check its installation"));
        assert.ok(!error.message.includes("fio login"));
        return true;
      },
    );
    assert.equal(stats().sleeps, 0);
  }
});

test("success case handles switch confirmation, allowed approvals, and proof reply", async () => {
  const nonce = "9999-ok";
  const fact = "smoke-fact-1a2b3c4d";
  const sent = [
    "Validated claude legacy (Claude Code legacy default account). Switching now.",
    "Harness switched to claude legacy (Claude Code legacy default account). Saved model/effort defaults for claude legacy were not accepted and were cleared.",
  ];
  const { reader, pushed } = makeReader(sent);

  const switched = await expectSmokeOutbound(
    reader,
    /Harness switched to claude legacy/i,
    "step 2 (claude legacy)",
    "switch",
  );
  assert.match(switched, /Harness switched to claude legacy/i);

  sent.push(
    [
      "The agent asks for permission:",
      "smoke_proof",
      "",
      "1. Allow always",
      "2. Allow once",
      "3. Reject once",
      "",
      "Reply with the number, or /stop.",
    ].join("\n"),
    `Multiple tools completed. PROOF ${nonce} FACT ${fact}`,
  );

  const reply = await expectSmokeOutbound(
    reader,
    new RegExp(`PROOF ${nonce}`),
    "step 2 (claude legacy)",
    "prompt",
  );
  assert.equal(reply, `Multiple tools completed. PROOF ${nonce} FACT ${fact}`);
  assert.deepEqual(pushed, ["2"]);
  assert.ok(reply.includes(fact));
});

test("unexpected approval stops and fails with stage without leaking raw approval text", async () => {
  const { reader, pushed } = makeReader([
    [
      "The agent asks for permission:",
      `shell rm -rf ${SYNTHETIC_SECRET}`,
      "",
      "1. Allow once",
      "2. Reject once",
      "",
      "Reply with the number, or /stop.",
    ].join("\n"),
  ]);

  await assert.rejects(
    () =>
      expectSmokeOutbound(
        reader,
        /PROOF 1111/,
        "step 2 (claude legacy)",
        "prompt",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SmokeFailure);
      assert.equal(error.stage, "prompt");
      assert.match(error.message, /unexpected approval/);
      assert.match(error.message, /step 2 \(claude legacy\)/);
      assert.match(error.message, /\[prompt\]/);
      assert.ok(!error.message.includes(SYNTHETIC_SECRET));
      return true;
    },
  );
  assert.deepEqual(pushed, ["/stop"]);
});

test("preserves actual 6-minute default deadline and times out with stage when no matching or terminal reply arrives", async () => {
  assert.equal(STEP_TIMEOUT_MS, 6 * 60_000);
  const { reader, stats } = makeReader(["… working"], { timeoutMs: 600 });

  await assert.rejects(
    () =>
      expectSmokeOutbound(
        reader,
        /PROOF 1111/,
        "step 2 (claude legacy)",
        "prompt",
      ),
    (error: unknown) => {
      assert.ok(error instanceof SmokeFailure);
      assert.equal(error.stage, "prompt");
      assert.match(
        error.message,
        /timed out during step 2 \(claude legacy\) \[prompt\]/,
      );
      return true;
    },
  );
  assert.equal(stats().sleeps, 4);
  assert.equal(stats().flushes, 4);
});
