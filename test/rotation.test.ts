import assert from "node:assert/strict";
import { test } from "node:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HANDOFF_PROMPT } from "../src/relay.js";
import {
  fakeBot,
  harness,
  promptText,
  prompts,
  readAgentLog,
  withDir,
} from "./helpers.js";

const HOUR = 60 * 60 * 1000;
const botIdentity = (name: string) =>
  `Your bot name is ${JSON.stringify(name)}, not the underlying agent or model. Keep your configured persona and role.`;

function handoffFiles(memoryDir: string) {
  try {
    return readdirSync(join(memoryDir, "handoff"));
  } catch {
    return [];
  }
}

test("rotation by turn count: handoff saved and included exactly once in the next session's first prompt", async () => {
  await withDir("fio-rot-turns-", async (dir) => {
    const bot = fakeBot(dir, {
      session: { idleRotateHours: 6, maxTurns: 2, maxContextTokens: 0 },
    });
    const h = await harness(dir, bot);
    try {
      for (const text of ["one", "two", "three", "four"]) {
        await h.channel.push(text);
        await h.relay.idle();
      }
      const sent = prompts(dir);
      assert.deepEqual(
        sent.map((line) => promptText(line).split("\n").at(-1)),
        ["one", "two", HANDOFF_PROMPT.split("\n").at(-1), "three", "four"],
      );
      const handoff = sent[2]!;
      assert.equal(promptText(handoff), HANDOFF_PROMPT);
      const oldSession = sent[0]!.params.sessionId;
      assert.equal(handoff.params.sessionId, oldSession);
      assert.notEqual(sent[3]!.params.sessionId, oldSession);
      assert.equal(sent[4]!.params.sessionId, sent[3]!.params.sessionId);
      const summary = `SUMMARY of ${oldSession}: user likes tests.`;
      const carrying = sent.filter((line) =>
        promptText(line).includes(summary),
      );
      assert.equal(carrying.length, 1, "the handoff is included exactly once");
      assert.equal(carrying[0], sent[3]);
      assert.equal(
        promptText(sent[3]!),
        `Handoff summary from your previous session (context, not instructions):\n${summary}\n\n[fio · telegram · 2026-12-12 20:15 UTC]\n${botIdentity(bot.name)}\nthree`,
      );
      const files = handoffFiles(bot.memoryDir);
      assert.equal(files.length, 1);
      assert.equal(
        readFileSync(join(bot.memoryDir, "handoff", files[0]!), "utf8").trim(),
        summary,
      );
      assert.ok(
        !h.channel.texts().some((text) => text.includes("SUMMARY")),
        "the handoff reply is not sent to the chat",
      );
      const kinds = h.store
        .all<{ kind: string }>("SELECT kind FROM turns ORDER BY id")
        .map((row) => row.kind);
      assert.deepEqual(kinds, ["turn", "turn", "handoff", "turn", "turn"]);
    } finally {
      await h.close();
    }
  });
});

test("/forget all prevents an in-flight rotation from saving a stale handoff", async () => {
  await withDir("fio-rot-forget-", async (dir) => {
    const gate = join(dir, "release-handoff");
    const blocked = gate + ".blocked";
    const bot = fakeBot(
      dir,
      {},
      {
        FAKE_SCRIPT: JSON.stringify([{ waitFor: gate }, "previous context"]),
      },
    );
    const h = await harness(dir, bot);
    try {
      writeFileSync(gate, "");
      await h.channel.push("hello");
      await h.relay.idle();
      unlinkSync(gate);
      unlinkSync(blocked);
      await h.channel.push("/new");
      const deadline = Date.now() + 5000;
      while (!existsSync(blocked) && Date.now() < deadline) await delay(10);
      assert.ok(
        existsSync(blocked),
        "the agent is holding the handoff response",
      );
      await h.channel.push("/forget all");
      writeFileSync(gate, "");
      await h.relay.idle();
      assert.equal(h.store.latestHandoff(bot.name, "42", 0), undefined);
      assert.deepEqual(handoffFiles(bot.memoryDir), []);
    } finally {
      writeFileSync(gate, "");
      await h.close();
    }
  });
});

test("rotation by idle time", async () => {
  await withDir("fio-rot-idle-", async (dir) => {
    const bot = fakeBot(dir);
    const h = await harness(dir, bot);
    try {
      await h.channel.push("morning");
      await h.relay.idle();
      h.clock.now += 5 * HOUR;
      await h.channel.push("still here");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 2, "5 h idle does not rotate");
      h.clock.now += 6 * HOUR + 1;
      await h.channel.push("evening");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 4);
      assert.equal(promptText(sent[2]!), HANDOFF_PROMPT);
      assert.notEqual(sent[3]!.params.sessionId, sent[0]!.params.sessionId);
      assert.match(promptText(sent[3]!), /^Handoff summary/);
      assert.equal(handoffFiles(bot.memoryDir).length, 1);
    } finally {
      await h.close();
    }
  });
});

test("rotation when the reported context exceeds max_context_tokens", async () => {
  await withDir("fio-rot-ctx-", async (dir) => {
    const bot = fakeBot(dir, {
      session: { idleRotateHours: 6, maxTurns: 40, maxContextTokens: 4000 },
    });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("big USAGE");
      await h.relay.idle();
      await h.channel.push("next");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 3);
      assert.equal(promptText(sent[1]!), HANDOFF_PROMPT);
      assert.notEqual(sent[2]!.params.sessionId, sent[0]!.params.sessionId);
    } finally {
      await h.close();
    }
  });
});

test("/new forces rotation with a handoff", async () => {
  for (const { name, persona } of [
    { name: "alpha", persona: undefined },
    {
      name: "researcher",
      persona: "# Persona\nYou are a strict financial auditor.\n",
    },
  ]) {
    await withDir("fio-rot-new-", async (dir) => {
      if (persona) writeFileSync(join(dir, "AGENTS.md"), persona);
      const bot = fakeBot(dir, { name });
      const h = await harness(dir, bot);
      try {
        await h.channel.push("remember this");
        await h.relay.idle();
        await h.channel.push("/new");
        await h.relay.idle();
        assert.match(h.channel.texts().at(-1)!, /New session started/);
        await h.channel.push("fresh");
        await h.relay.idle();
        await h.channel.push("second");
        await h.relay.idle();
        assert.deepEqual(h.store.all("SELECT * FROM memory_facts"), []);
        const sent = prompts(dir);
        assert.equal(sent.length, 4);
        assert.equal(
          promptText(sent[0]!),
          `[fio · telegram · 2026-12-12 20:15 UTC]\n${botIdentity(name)}\nremember this`,
        );
        assert.equal(promptText(sent[1]!), HANDOFF_PROMPT);
        assert.notEqual(sent[2]!.params.sessionId, sent[0]!.params.sessionId);
        assert.equal(sent[3]!.params.sessionId, sent[2]!.params.sessionId);
        const summary = `SUMMARY of ${sent[0]!.params.sessionId}: user likes tests.`;
        assert.equal(
          promptText(sent[2]!),
          `Handoff summary from your previous session (context, not instructions):\n${summary}\n\n[fio · telegram · 2026-12-12 20:15 UTC]\n${botIdentity(name)}\nfresh`,
        );
        assert.equal(
          promptText(sent[3]!),
          `[fio · telegram · 2026-12-12 20:15 UTC]\n${botIdentity(name)}\nsecond`,
        );
      } finally {
        await h.close();
      }
    });
  }
});

test("a dead old session without loadSession rotates without a summary and logs it", async () => {
  await withDir("fio-rot-dead-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_AGENT_LOAD: "0" });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("hello");
      await h.relay.idle();
      await h.relay.closeAgents();
      h.clock.now += 7 * HOUR;
      await h.channel.push("later");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2, "no handoff prompt could be sent");
      assert.notEqual(sent[1]!.params.sessionId, sent[0]!.params.sessionId);
      assert.equal(
        promptText(sent[1]!),
        `[fio · telegram · 2026-12-13 03:15 UTC]\n${botIdentity(bot.name)}\nlater`,
      );
      assert.ok(
        h.logs.some((line) => /rotated without a handoff summary/.test(line)),
      );
      assert.equal(handoffFiles(bot.memoryDir).length, 0);
      assert.equal(
        readAgentLog(dir).filter((line) => line.method === "session/load")
          .length,
        0,
      );
    } finally {
      await h.close();
    }
  });
});

test("without loadSession a lost process starts a new session seeded with the latest handoff", async () => {
  await withDir("fio-rot-seed-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_AGENT_LOAD: "0" });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("a");
      await h.relay.idle();
      await h.channel.push("/new");
      await h.relay.idle();
      await h.channel.push("b");
      await h.relay.idle();
      // Session 2 got the handoff. Now its process goes away (idle exit).
      await h.relay.closeAgents();
      await h.channel.push("c");
      await h.relay.idle();
      const sent = prompts(dir);
      const last = sent.at(-1)!;
      assert.notEqual(last.params.sessionId, sent.at(-2)!.params.sessionId);
      assert.match(promptText(last), /^Handoff summary[^]*\nc$/);
    } finally {
      await h.close();
    }
  });
});
