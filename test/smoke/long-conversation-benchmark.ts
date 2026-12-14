#!/usr/bin/env node
/**
 * Reproducible synthetic long-conversation & memory audit benchmark for Fio.
 *
 * Uses Fio's real Relay, Store, AutomaticMemory, Transcript, Curator, and
 * MemoryFiles against the existing tool-free fake ACP agent (`FAKE_TOOL_FREE=1`,
 * zero network calls, zero credentials, zero external services, zero new deps).
 * All temporary state (SQLite, agent logs, state dirs, memory dirs) is written
 * strictly inside a fresh directory under `os.tmpdir()` (`TMPDIR`) and removed
 * on exit by `withDir`.
 *
 * Usage:
 *   node --import tsx test/smoke/long-conversation-benchmark.ts
 *
 * Cost accounting note:
 *   This benchmark measures ONLY local mock prompt bytes, local wall-clock
 *   latency, and handoff counts. The tool-free fake ACP returns no token usage
 *   (`usage_source = "missing"`). Real provider token or dollar costs are never
 *   inferred from mock local bytes or latency.
 */
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import type { AgentConfig } from "../../src/config.js";
import { harnessKey } from "../../src/harness-selector.js";
import { CONTINUITY_INTRO } from "../../src/memory/automatic.js";
import { MemoryFiles } from "../../src/memory/files.js";
import { HANDOFF_PROMPT } from "../../src/relay.js";
import {
  FAKE_AGENT,
  fakeBot,
  harness,
  prompts,
  promptText,
  readAgentLog,
  T0,
  TSX,
  withDir,
  type AgentLogLine,
  type Harness,
} from "../helpers.js";

interface InvariantResult {
  id: string;
  scenario: string;
  passed: boolean;
  expected: string;
  observed: string;
}

interface TurnSample {
  scenario: string;
  chatId: string;
  promptUtf8Bytes: number;
  promptJsonBytes: number;
  elapsedMs: number;
  triggeredHandoff: boolean;
}

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index]!;
}

function summarizeNumbers(values: readonly number[]) {
  if (!values.length) {
    return { count: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0, total: 0 };
  }
  const total = values.reduce((sum, v) => sum + v, 0);
  return {
    count: values.length,
    min: Math.min(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    mean: Number((total / values.length).toFixed(2)),
    total: Number(total.toFixed(2)),
  };
}

function extractContinuityBlock(text: string): string {
  const start = text.indexOf(CONTINUITY_INTRO);
  if (start < 0) return "";
  const end = text.indexOf("\n\n", start);
  return end < 0 ? text.slice(start) : text.slice(start, end + 2);
}

async function runBenchmark() {
  const benchmarkStarted = performance.now();
  const invariants: InvariantResult[] = [];
  const observations: Record<string, unknown> = {};
  const ordinarySamples: TurnSample[] = [];
  const handoffPromptBytes: number[] = [];
  const check = (
    id: string,
    scenario: string,
    passed: boolean,
    expected: string,
    observed: string,
  ) => {
    invariants.push({ id, scenario, passed, expected, observed });
  };

  await withDir("fio-long-bench-", async (dir) => {
    const clock = { now: T0 };
    let inboundSeq = 0;
    const nextMessageId = () => `bench-${++inboundSeq}`;

    const makeAgent = (tag: "alpha" | "beta"): AgentConfig => ({
      command: process.execPath,
      args: ["--import", TSX, FAKE_AGENT, "--profile", tag],
      cwd: dir,
      idleExitMinutes: 15,
      env: {
        FAKE_TOOL_FREE: "1",
        FAKE_AGENT_LOG: join(dir, "agent.jsonl"),
        FAKE_AGENT_STATE: join(dir, `state-${tag}`),
      },
    });

    const makeBot = (tag: "alpha" | "beta") =>
      fakeBot(dir, { agent: makeAgent(tag) });

    async function send(
      h: Harness,
      scenario: string,
      text: string,
      chatId = "42",
    ): Promise<{
      replies: string[];
      elapsedMs: number;
      promptLines: AgentLogLine[];
      ordinaryPrompt?: AgentLogLine;
      handoffPrompts: AgentLogLine[];
    }> {
      clock.now += 1_000;
      const beforeSent = h.channel.sent.length;
      const beforePrompts = prompts(dir).length;
      const t0 = performance.now();
      await h.channel.push(text, chatId, nextMessageId());
      await h.relay.idle();
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      const newPrompts = prompts(dir).slice(beforePrompts);
      const handoffPrompts = newPrompts.filter(
        (line) => promptText(line) === HANDOFF_PROMPT,
      );
      const ordinaryPrompt = newPrompts.find(
        (line) => promptText(line) !== HANDOFF_PROMPT,
      );
      for (const hp of handoffPrompts) {
        handoffPromptBytes.push(Buffer.byteLength(promptText(hp)));
      }
      if (ordinaryPrompt) {
        ordinarySamples.push({
          scenario,
          chatId,
          promptUtf8Bytes: Buffer.byteLength(promptText(ordinaryPrompt)),
          promptJsonBytes: Buffer.byteLength(
            JSON.stringify(ordinaryPrompt.params.prompt ?? []),
          ),
          elapsedMs,
          triggeredHandoff: handoffPrompts.length > 0,
        });
      }
      return {
        replies: h.channel.sent.slice(beforeSent).map((item) => item.text),
        elapsedMs,
        promptLines: newPrompts,
        ordinaryPrompt,
        handoffPrompts,
      };
    }

    // =========================================================================
    // Relay 1 (Harness Alpha): Corrections, Long Conversation Rotation, /forget
    // =========================================================================
    const h1 = await harness(dir, makeBot("alpha"), { clock });
    let preRestartSessionId: string | undefined;
    let preRestartPid: number | undefined;
    let rotationTurnElapsedMs = 0;

    try {
      // --- Scenario 1: Standing instructions & automatic factual correction ---
      const rule1 = "Nunca publique uma matéria sem conferir a fonte original.";
      const rule2 =
        "Nos textos da Usinagem360, use títulos curtos e sem emojis.";
      await send(h1, "seed-rules", rule1);
      await send(h1, "seed-rules", rule2);

      // 1a. Portuguese preference correction
      await send(h1, "correction", "Prefiro café com açúcar.");
      await send(h1, "correction", "Correção: Prefiro café sem açúcar.");
      const ptPrefQuery = await send(
        h1,
        "correction",
        "Como eu prefiro meu café?",
      );
      const ptPrefPrompt = promptText(ptPrefQuery.ordinaryPrompt!);
      check(
        "correction.pt_preference",
        "automatic-correction",
        ptPrefPrompt.includes("Prefiro café sem açúcar.") &&
          !ptPrefPrompt.includes("Prefiro café com açúcar."),
        "Actual ACP prompt contains corrected PT preference and omits superseded preference",
        JSON.stringify({
          hasCorrected: ptPrefPrompt.includes("Prefiro café sem açúcar."),
          hasOld: ptPrefPrompt.includes("Prefiro café com açúcar."),
        }),
      );

      // 1b. Portuguese project decision correction
      await send(h1, "correction", "Decidimos usar SQLite no projeto Atlas.");
      await send(
        h1,
        "correction",
        "Correção: Decidimos usar PostgreSQL no projeto Atlas.",
      );
      const ptDecQuery = await send(
        h1,
        "correction",
        "O que decidimos no projeto Atlas?",
      );
      const ptDecPrompt = promptText(ptDecQuery.ordinaryPrompt!);
      check(
        "correction.pt_project_decision",
        "automatic-correction",
        ptDecPrompt.includes("Decidimos usar PostgreSQL no projeto Atlas.") &&
          !ptDecPrompt.includes("Decidimos usar SQLite no projeto Atlas."),
        "Actual ACP prompt contains corrected PT project decision and omits superseded SQLite decision",
        JSON.stringify({
          hasCorrected: ptDecPrompt.includes(
            "Decidimos usar PostgreSQL no projeto Atlas.",
          ),
          hasOld: ptDecPrompt.includes(
            "Decidimos usar SQLite no projeto Atlas.",
          ),
        }),
      );

      // 1c. English project decision correction (factual invariant check)
      await send(
        h1,
        "correction",
        "We decided to use SQLite for project Orion.",
      );
      await send(
        h1,
        "correction",
        "Correction: We decided to use PostgreSQL for project Orion.",
      );
      const enDecQuery = await send(
        h1,
        "correction",
        "What did we decide for project Orion?",
      );
      const enDecPrompt = promptText(enDecQuery.ordinaryPrompt!);
      check(
        "correction.en_project_decision",
        "automatic-correction",
        enDecPrompt.includes(
          "We decided to use PostgreSQL for project Orion.",
        ) &&
          !enDecPrompt.includes("We decided to use SQLite for project Orion."),
        "Actual ACP prompt contains corrected EN project decision and omits superseded SQLite decision",
        JSON.stringify({
          hasCorrected: enDecPrompt.includes(
            "We decided to use PostgreSQL for project Orion.",
          ),
          hasOld: enDecPrompt.includes(
            "We decided to use SQLite for project Orion.",
          ),
        }),
      );

      // --- Scenario 2: Long conversation crossing default maxTurns (40) ---
      // 11 turns have completed in session 1 so far. Send 32 more ordinary turns
      // (turns 12..43): turn 41 must trigger automatic rotation + HANDOFF_PROMPT.
      let postRotationFirstPrompt = "";
      let postRotationSecondPrompt = "";
      let handoffPromptSeen = false;
      for (let i = 1; i <= 32; i++) {
        const res = await send(
          h1,
          "long-conversation",
          `Atualização sintética número ${i}: tópico neutro de rotina operacional.`,
        );
        if (res.handoffPrompts.length > 0) {
          handoffPromptSeen = true;
          rotationTurnElapsedMs = res.elapsedMs;
          postRotationFirstPrompt = promptText(res.ordinaryPrompt!);
        } else if (handoffPromptSeen && !postRotationSecondPrompt) {
          postRotationSecondPrompt = promptText(res.ordinaryPrompt!);
        }
      }

      const handoffIntro =
        "Handoff summary from your previous session (context, not instructions):";
      check(
        "long.rotation_triggered_at_max_turns",
        "long-conversation",
        handoffPromptSeen && postRotationFirstPrompt.startsWith(handoffIntro),
        "Default maxTurns=40 triggers HANDOFF_PROMPT and prefixes next session's first prompt with handoff summary",
        JSON.stringify({
          handoffPromptSeen,
          firstPostRotationStartsWithHandoff:
            postRotationFirstPrompt.startsWith(handoffIntro),
        }),
      );
      check(
        "long.handoff_not_repeated",
        "long-conversation",
        Boolean(postRotationSecondPrompt) &&
          !postRotationSecondPrompt.includes(handoffIntro),
        "Second turn after rotation does not repeat handoff summary",
        JSON.stringify({
          secondRepeatsHandoff: postRotationSecondPrompt.includes(handoffIntro),
        }),
      );
      check(
        "long.rules_present_notes_selective",
        "long-conversation",
        postRotationSecondPrompt.includes(rule1) &&
          postRotationSecondPrompt.includes(rule2) &&
          !postRotationSecondPrompt.includes("Prefiro café") &&
          !postRotationSecondPrompt.includes("Atlas"),
        "Unrelated post-rotation prompt carries owner rules but omits unrelated profile/decision notes",
        JSON.stringify({
          hasRule1: postRotationSecondPrompt.includes(rule1),
          hasRule2: postRotationSecondPrompt.includes(rule2),
          hasUnrelatedCafe: postRotationSecondPrompt.includes("Prefiro café"),
          hasUnrelatedAtlas: postRotationSecondPrompt.includes("Atlas"),
        }),
      );

      // --- Scenario 3: /forget ---
      await send(h1, "forget", "Prefiro chá verde gelado.");
      await send(h1, "forget", "Código interno Zephyr-9981.");
      const beforeForgetTea = await send(
        h1,
        "forget",
        "Como eu prefiro meu chá?",
      );
      const beforeForgetRecall = await send(h1, "forget", "/recall zephyr");
      const acpCountBeforeForget = prompts(dir).length;
      await send(h1, "forget", "/forget chá");
      await send(h1, "forget", "/forget zephyr");
      const acpCountAfterForget = prompts(dir).length;
      const afterForgetTea = await send(
        h1,
        "forget",
        "Como eu prefiro meu chá?",
      );
      const afterForgetRecall = await send(h1, "forget", "/recall zephyr");
      const handoffsAfterForget = h1.store.all<{ id: number }>(
        "SELECT id FROM handoffs WHERE bot=? AND chat_id=?",
        "test",
        "42",
      );
      check(
        "forget.removes_fact_and_transcript_without_acp",
        "forget",
        promptText(beforeForgetTea.ordinaryPrompt!).includes(
          "Prefiro chá verde gelado.",
        ) &&
          beforeForgetRecall.replies.join("\n").includes("Zephyr-9981") &&
          acpCountAfterForget === acpCountBeforeForget &&
          !promptText(afterForgetTea.ordinaryPrompt!).includes("chá verde") &&
          afterForgetRecall.replies
            .join("\n")
            .includes("No matching transcript entries."),
        "/forget bypasses ACP, removes matching automatic facts from prompts and transcript entries from /recall",
        JSON.stringify({
          beforeHadFact: promptText(beforeForgetTea.ordinaryPrompt!).includes(
            "Prefiro chá verde gelado.",
          ),
          beforeRecallMatched: beforeForgetRecall.replies
            .join("\n")
            .includes("Zephyr-9981"),
          acpPromptsAddedByForget: acpCountAfterForget - acpCountBeforeForget,
          afterStillHasFact: promptText(
            afterForgetTea.ordinaryPrompt!,
          ).includes("chá verde"),
          afterRecallReply: afterForgetRecall.replies.join(" | "),
        }),
      );
      observations.handoffsAfterForget = handoffsAfterForget.length;

      preRestartSessionId = h1.store.activeSession("test", "42")?.session_id;
      preRestartPid = prompts(dir).at(-1)?.pid;
    } finally {
      await h1.close();
    }

    // =========================================================================
    // Relay 2 (Same SQLite DB): Restart, Cross-User Isolation, Harness Switch
    // =========================================================================
    const logLenBeforeRestart = readAgentLog(dir).length;
    const h2 = await harness(dir, makeBot("alpha"), { clock });
    let restartFirstTurnElapsedMs = 0;
    let switchFirstTurnElapsedMs = 0;

    try {
      // --- Scenario 4: Restart on same DB ---
      const afterRestartQuery = await send(
        h2,
        "restart",
        "Como eu prefiro meu café?",
      );
      restartFirstTurnElapsedMs = afterRestartQuery.elapsedMs;
      const restartPrompt = promptText(afterRestartQuery.ordinaryPrompt!);
      const postRestartLog = readAgentLog(dir).slice(logLenBeforeRestart);
      const loadedPreRestartSession = postRestartLog.some(
        (line) =>
          line.method === "session/load" &&
          line.params.sessionId === preRestartSessionId,
      );
      const postRestartPid = afterRestartQuery.ordinaryPrompt?.pid;
      check(
        "restart.same_db_resumes_session_and_memory",
        "restart",
        Boolean(preRestartSessionId) &&
          loadedPreRestartSession &&
          postRestartPid !== preRestartPid &&
          restartPrompt.includes("Prefiro café sem açúcar.") &&
          !restartPrompt.includes("Prefiro café com açúcar.") &&
          !restartPrompt.includes("chá verde") &&
          restartPrompt.includes("Usinagem360"),
        "New Relay process on same fio.sqlite loads prior ACP session and injects persisted corrected facts & rules",
        JSON.stringify({
          preRestartSessionId,
          loadedPreRestartSession,
          pidChanged: postRestartPid !== preRestartPid,
          hasCorrectedCafe: restartPrompt.includes("Prefiro café sem açúcar."),
          hasOldCafe: restartPrompt.includes("Prefiro café com açúcar."),
          hasForgottenTea: restartPrompt.includes("chá verde"),
          hasRule: restartPrompt.includes("Usinagem360"),
        }),
      );

      // --- Scenario 5: Cross-user isolation ---
      const user100Turn = await send(
        h2,
        "cross-user",
        "Como eu prefiro meu café? O que decidimos no projeto Atlas?",
        "100",
      );
      const user100Prompt = promptText(user100Turn.ordinaryPrompt!);
      const user100Recall = await send(
        h2,
        "cross-user",
        "/recall Orion",
        "100",
      );
      const user100Memory = await send(h2, "cross-user", "/memory", "100");
      const leakedTokens = [
        "Prefiro café",
        "PostgreSQL",
        "SQLite",
        "Usinagem360",
        "fonte original",
        "Handoff summary",
      ].filter((needle) => user100Prompt.includes(needle));
      check(
        "isolation.prompt_and_commands",
        "cross-user",
        leakedTokens.length === 0 &&
          user100Recall.replies
            .join("\n")
            .includes("No matching transcript entries.") &&
          user100Memory.replies.join("\n").includes("No automatic facts."),
        "User 100 receives none of User 42's facts, rules, handoff prompt prefix, or transcript recall",
        JSON.stringify({
          leakedTokensInPrompt: leakedTokens,
          user100Recall: user100Recall.replies.join(" | "),
          user100Memory: user100Memory.replies.join(" | "),
        }),
      );

      // Check shared bot Markdown handoff directory exposure (factual audit check)
      const sharedHandoffHits = new MemoryFiles(makeBot("alpha").memoryDir)
        .searchHits("ok")
        .filter((hit) => hit.path.startsWith("handoff/"));
      observations.sharedHandoffFiles = sharedHandoffHits.length;

      // --- Scenario 6: Harness switch (Alpha -> Beta -> Alpha) ---
      await send(h2, "switch-prep", "Nota de continuidade alpha-turn-one.");
      await send(h2, "switch-prep", "Nota provisória delta-77 de teste.");
      await send(h2, "switch-prep", "/forget delta-77");
      await send(h2, "switch-prep", "Nota de continuidade alpha-turn-two.");
      const alphaSessionBeforeSwitch = h2.store.activeSession(
        "test",
        "42",
      )?.session_id;
      await h2.relay.idle();

      const agentBeta = makeAgent("beta");
      await h2.relay.switchHarness(agentBeta, harnessKey(agentBeta));
      const betaSessionImmediatelyAfterSwitch = h2.store.activeSession(
        "test",
        "42",
      );

      const betaTurn1 = await send(
        h2,
        "switch-to-beta",
        "Continuando no harness B: como eu prefiro meu café?",
      );
      switchFirstTurnElapsedMs = betaTurn1.elapsedMs;
      const betaPrompt1 = promptText(betaTurn1.ordinaryPrompt!);
      const betaContinuity = extractContinuityBlock(betaPrompt1);
      const betaContinuityBytes = Buffer.byteLength(betaContinuity);

      check(
        "switch.a_to_b_continuity_and_forget",
        "harness-switch",
        betaSessionImmediatelyAfterSwitch === undefined &&
          betaContinuity.startsWith(CONTINUITY_INTRO) &&
          betaContinuityBytes <= 2000 &&
          betaContinuity.includes("alpha-turn-one") &&
          betaContinuity.includes("alpha-turn-two") &&
          !betaContinuity.includes("delta-77") &&
          betaPrompt1.includes("Prefiro café sem açúcar.") &&
          betaPrompt1.includes("Usinagem360"),
        "First turn on Harness B gets bounded (<=2000 B) continuity of unforgotten Alpha turns plus corrected facts & rules",
        JSON.stringify({
          betaStartedFresh: betaSessionImmediatelyAfterSwitch === undefined,
          hasContinuity: betaContinuity.startsWith(CONTINUITY_INTRO),
          continuityBytes: betaContinuityBytes,
          hasAlphaOne: betaContinuity.includes("alpha-turn-one"),
          hasAlphaTwo: betaContinuity.includes("alpha-turn-two"),
          leakedForgottenDelta77: betaContinuity.includes("delta-77"),
          hasCorrectedCafe: betaPrompt1.includes("Prefiro café sem açúcar."),
          hasRule: betaPrompt1.includes("Usinagem360"),
        }),
      );

      // Factual observation: does Alpha's prior handoff cross into Beta's fresh session?
      const betaReceivedAlphaHandoff = betaPrompt1.includes(
        "Handoff summary from your previous session",
      );
      observations.betaReceivedAlphaHandoff = betaReceivedAlphaHandoff;

      const betaTurn2 = await send(
        h2,
        "switch-on-beta",
        "Segunda mensagem no harness B: beta-turn-two.",
      );
      const betaPrompt2 = promptText(betaTurn2.ordinaryPrompt!);
      check(
        "switch.continuity_not_repeated",
        "harness-switch",
        !betaPrompt2.includes(CONTINUITY_INTRO) &&
          !betaPrompt2.includes("Handoff summary"),
        "Second turn on Harness B does not repeat continuity or handoff blocks",
        JSON.stringify({
          repeatsContinuity: betaPrompt2.includes(CONTINUITY_INTRO),
          repeatsHandoff: betaPrompt2.includes("Handoff summary"),
        }),
      );

      const user100Beta = await send(
        h2,
        "switch-isolation",
        "Oi do usuário 100 no harness B.",
        "100",
      );
      const user100BetaPrompt = promptText(user100Beta.ordinaryPrompt!);
      check(
        "switch.cross_user_isolated_on_beta",
        "harness-switch",
        user100BetaPrompt.includes("O que decidimos no projeto Atlas?") &&
          !user100BetaPrompt.includes("alpha-turn") &&
          !user100BetaPrompt.includes("Prefiro café") &&
          !user100BetaPrompt.includes("Handoff summary"),
        "User 100 on Harness B receives no continuity, handoff, or facts from User 42",
        JSON.stringify({
          hasContinuity: user100BetaPrompt.includes(CONTINUITY_INTRO),
          hasAlphaTurn: user100BetaPrompt.includes("alpha-turn"),
          hasCafe: user100BetaPrompt.includes("Prefiro café"),
          hasHandoff: user100BetaPrompt.includes("Handoff summary"),
        }),
      );

      await h2.relay.idle();
      const logLenBeforeSwitchBack = readAgentLog(dir).length;
      const agentAlpha = makeAgent("alpha");
      await h2.relay.switchHarness(agentAlpha, harnessKey(agentAlpha));

      const alphaReturnTurn = await send(
        h2,
        "switch-back-to-alpha",
        "De volta ao harness A.",
      );
      const alphaReturnPrompt = promptText(alphaReturnTurn.ordinaryPrompt!);
      const alphaReturnContinuity = extractContinuityBlock(alphaReturnPrompt);
      const switchBackLog = readAgentLog(dir).slice(logLenBeforeSwitchBack);
      const alphaResumedOwnSession = switchBackLog.some(
        (line) =>
          line.method === "session/load" &&
          line.params.sessionId === alphaSessionBeforeSwitch,
      );
      check(
        "switch.b_to_a_resumes_and_carries_beta_turns_only",
        "harness-switch",
        alphaResumedOwnSession &&
          alphaReturnContinuity.startsWith(CONTINUITY_INTRO) &&
          alphaReturnContinuity.includes("beta-turn-two") &&
          !alphaReturnContinuity.includes("alpha-turn-one"),
        "Switching back to Alpha calls session/load on Alpha's session and injects only Beta's intervening turns",
        JSON.stringify({
          alphaResumedOwnSession,
          hasContinuity: alphaReturnContinuity.startsWith(CONTINUITY_INTRO),
          hasBetaTwo: alphaReturnContinuity.includes("beta-turn-two"),
          replayedAlphaOne: alphaReturnContinuity.includes("alpha-turn-one"),
        }),
      );

      // Collect SQLite turn & handoff telemetry before closing h2
      const dbTurns = h2.store.all<{
        kind: string;
        usage_source: string | null;
        prompt_chars: number;
      }>("SELECT kind, usage_source, prompt_chars FROM turns ORDER BY id");
      const dbHandoffs = h2.store.all<{ id: number; session_id: string }>(
        "SELECT id, session_id FROM handoffs ORDER BY id",
      );
      const usageSources = dbTurns.reduce<Record<string, number>>(
        (acc, row) => {
          const key = row.usage_source ?? "null";
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        },
        {},
      );

      const user42LongSamples = ordinarySamples.filter(
        (s) => s.scenario === "long-conversation",
      );
      const totalBenchmarkWallMs = Number(
        (performance.now() - benchmarkStarted).toFixed(2),
      );
      const failing = invariants.filter((item) => !item.passed);

      const report = {
        benchmark: "fio-synthetic-long-conversation-audit",
        environment: {
          nodeVersion: process.version,
          acpFixture: "test/fixtures/fake-agent.ts (FAKE_TOOL_FREE=1)",
          networkCalls: 0,
          realProviderCalls: 0,
        },
        costs: {
          mockLocalOnly: true,
          realProviderTokens: null,
          realProviderCostUsd: null,
          usageSourcesInSqlite: usageSources,
          note: "All measurements are local mock prompt bytes and local wall-clock latency against a tool-free fake ACP. Provider token/USD costs are NOT inferred.",
        },
        counts: {
          ordinaryTurnsLogged: ordinarySamples.length,
          handoffPromptsLogged: handoffPromptBytes.length,
          sqliteTurnsRows: dbTurns.length,
          sqliteOrdinaryRows: dbTurns.filter((r) => r.kind === "turn").length,
          sqliteHandoffRows: dbTurns.filter((r) => r.kind === "handoff").length,
          sqliteHandoffsTableRows: dbHandoffs.length,
        },
        promptBytes: {
          allOrdinaryUtf8: summarizeNumbers(
            ordinarySamples.map((s) => s.promptUtf8Bytes),
          ),
          allOrdinaryJson: summarizeNumbers(
            ordinarySamples.map((s) => s.promptJsonBytes),
          ),
          longConversationUtf8: {
            first: user42LongSamples[0]?.promptUtf8Bytes ?? 0,
            last: user42LongSamples.at(-1)?.promptUtf8Bytes ?? 0,
            ...summarizeNumbers(
              user42LongSamples.map((s) => s.promptUtf8Bytes),
            ),
          },
          handoffUtf8: summarizeNumbers(handoffPromptBytes),
        },
        latencyMs: {
          allOrdinaryWallMs: summarizeNumbers(
            ordinarySamples.map((s) => s.elapsedMs),
          ),
          rotationTurnWallMs: rotationTurnElapsedMs,
          restartFirstTurnWallMs: restartFirstTurnElapsedMs,
          switchFirstTurnWallMs: switchFirstTurnElapsedMs,
          totalBenchmarkWallMs,
        },
        observations,
        invariants: {
          total: invariants.length,
          passed: invariants.length - failing.length,
          failed: failing.length,
          failingIds: failing.map((item) => item.id),
          details: invariants,
        },
      };

      console.log(JSON.stringify(report, null, 2));
    } finally {
      await h2.close();
    }
  });
}

runBenchmark().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
