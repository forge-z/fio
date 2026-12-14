import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentConfig } from "../src/config.js";
import {
  fakeBot,
  harness,
  T0,
  withDir,
  type AgentLogLine,
  type Harness,
} from "./helpers.js";

// Two synthetic accounts ("a" and "b") of the fake ACP agent. Each has its own
// log and session state, so "b" can never load a session created by "a".
function accounts(dir: string) {
  const base = fakeBot(dir).agent;
  const account = (name: string): AgentConfig => ({
    ...base,
    // A different command line is a different custom account key.
    args: [...base.args, `--account=${name}`],
    env: {
      FAKE_AGENT_LOG: join(dir, `${name}.jsonl`),
      FAKE_AGENT_STATE: join(dir, `state-${name}`),
    },
  });
  return { a: account("a"), b: account("b") };
}

function log(dir: string, name: string): AgentLogLine[] {
  const file = join(dir, `${name}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentLogLine);
}

/** Prompt texts the given account received, in order. */
function sent(dir: string, name: string) {
  return log(dir, name)
    .filter((line) => line.method === "session/prompt")
    .map((line) =>
      (line.params.prompt ?? []).map((block) => block.text ?? "").join(""),
    );
}

// Opening words of the continuity block Fio adds after a harness change.
const CONTINUITY_INTRO =
  "Recent messages in this chat before the harness change";

/** The continuity block of one prompt, or "" when it has none. */
function block(prompt: string) {
  const start = prompt.indexOf(CONTINUITY_INTRO);
  if (start < 0) return "";
  const end = prompt.indexOf("\n\n", start);
  return prompt.slice(start, end < 0 ? undefined : end);
}

async function setup(dir: string) {
  const { a, b } = accounts(dir);
  const bot = fakeBot(dir, { agent: a });
  const h = await harness(dir, bot);
  return { h, a, b };
}

/** Sends one message, waits for the reply and advances the clock. */
async function say(h: Harness, text: string, chatId = "42") {
  h.clock.now += 1000;
  await h.channel.push(text, chatId);
  await h.relay.idle();
  h.clock.now += 1000;
}

async function switchTo(h: Harness, agent: AgentConfig) {
  await h.relay.idle();
  h.clock.now += 1000;
  await h.relay.switchHarness(agent);
  h.clock.now += 1000;
}

test("a switched harness receives this chat's recent turns once, never another chat's", async () => {
  await withDir("fio-continuity-", async (dir) => {
    const { h, a, b } = await setup(dir);
    try {
      // Two private chats and a group talk to account "a" at the same time.
      await Promise.all([
        h.channel.push("Projeto Atlas usa banco azul.", "100"),
        h.channel.push("Projeto Borealis usa banco verde.", "200"),
        h.relay.receive({
          channel: "telegram",
          chatId: "-500",
          senderId: "100",
          messageId: "g1",
          text: "Segredo do grupo: laranja.",
        }),
      ]);
      await h.relay.idle();
      h.clock.now += 1000;
      await switchTo(h, b);

      await say(h, "E agora?", "100");
      await say(h, "E agora?", "200");
      h.clock.now += 1000;
      await h.relay.receive({
        channel: "telegram",
        chatId: "-500",
        senderId: "100",
        messageId: "g2",
        text: "E agora no grupo?",
      });
      await h.relay.idle();
      const [p100, p200, group] = sent(dir, "b");
      const c100 = block(p100!);
      const c200 = block(p200!);
      assert.match(c100, /Projeto Atlas usa banco azul\./);
      assert.match(c100, /reply 1 to: Projeto Atlas usa banco azul\./);
      assert.doesNotMatch(p100!, /Borealis|laranja/);
      assert.match(c200, /Projeto Borealis usa banco verde\./);
      assert.doesNotMatch(p200!, /Atlas|laranja/);
      // Groups have no private transcript: nothing is carried there.
      assert.equal(block(group!), "");
      assert.doesNotMatch(group!, /Atlas|Borealis/);
      // The question itself is the message, not part of the history block.
      assert.doesNotMatch(c100, /E agora\?/);

      // Only the first prompt after the switch carries the block.
      await say(h, "Segunda pergunta em b.", "100");
      assert.equal(block(sent(dir, "b").at(-1)!), "");

      // Switching back resumes a's own session and adds only what b saw.
      await switchTo(h, a);
      await say(h, "De volta ao a.", "100");
      const back = sent(dir, "a").at(-1)!;
      const carried = block(back);
      assert.match(carried, /E agora\?/);
      assert.match(carried, /Segunda pergunta em b\./);
      assert.doesNotMatch(carried, /Atlas/, "a already has its own turns");
      assert.doesNotMatch(back, /Borealis/);
      assert.ok(
        log(dir, "a").some((line) => line.method === "session/load"),
        "a resumed its own session",
      );
      // Chat 200 never talked to b after its first turn there: a gets only b's turns.
      await say(h, "Chat 200 de volta.", "200");
      const back200 = block(sent(dir, "a").at(-1)!);
      assert.match(back200, /E agora\?/);
      assert.doesNotMatch(back200, /Atlas|Segunda pergunta|Borealis usa/);
    } finally {
      await h.close();
    }
  });
});

test("the carried history is bounded and keeps the newest turns", async () => {
  await withDir("fio-continuity-cap-", async (dir) => {
    const { h, b } = await setup(dir);
    try {
      for (let n = 1; n <= 15; n++)
        await say(
          h,
          `mensagem ${String(n).padStart(2, "0")} ` + "x".repeat(300),
        );
      await switchTo(h, b);
      await say(h, "Continue.");
      const carried = block(sent(dir, "b")[0]!);
      assert.ok(carried, "a history block was sent");
      assert.ok(
        Buffer.byteLength(carried) <= 2000,
        `block has ${Buffer.byteLength(carried)} bytes`,
      );
      assert.match(carried, /mensagem 15/);
      assert.doesNotMatch(carried, /mensagem 01 /);
    } finally {
      await h.close();
    }
  });
});

test("forgotten, cleared or paused memory never reaches the new harness", async () => {
  await withDir("fio-continuity-forget-", async (dir) => {
    const { h, a, b } = await setup(dir);
    try {
      await say(h, "Meu apelido de infância é abacaxi.");
      await say(h, "Prefiro reuniões curtas.");
      await say(h, "/forget abacaxi");
      await switchTo(h, b);
      await say(h, "O que você sabe?");
      const first = sent(dir, "b")[0]!;
      assert.match(block(first), /Prefiro reuniões curtas\./);
      assert.doesNotMatch(first, /abacaxi/);

      // A cleared transcript carries nothing.
      await say(h, "Assunto pera em b.");
      await say(h, "/recall clear");
      await switchTo(h, a);
      await say(h, "E agora em a?");
      const second = sent(dir, "a").at(-1)!;
      assert.equal(block(second), "");
      assert.doesNotMatch(second, /pera|abacaxi/);

      // Paused memory carries nothing either.
      await say(h, "Assunto uva em a.");
      await say(h, "/memory off");
      await switchTo(h, b);
      await say(h, "E agora em b?");
      const third = sent(dir, "b").at(-1)!;
      assert.equal(block(third), "");
      assert.doesNotMatch(third, /uva/);
    } finally {
      await h.close();
    }
  });
});

test("history from before /new or /model reset never reaches another harness", async () => {
  await withDir("fio-continuity-new-", async (dir) => {
    const { h, a, b } = await setup(dir);
    try {
      await say(h, "Antes do new: kiwi.");
      await say(h, "/new");
      await say(h, "Depois do new: manga.");
      await switchTo(h, b);
      await say(h, "Continue em b.");
      const first = block(sent(dir, "b")[0]!);
      assert.match(first, /manga/);
      assert.doesNotMatch(first, /kiwi/);

      // /new on b, where b has history: a must not resume its older session.
      await say(h, "Mais um em b: caju.");
      await say(h, "/new");
      await switchTo(h, a);
      await say(h, "Continue em a.");
      const back = sent(dir, "a").at(-1)!;
      assert.equal(block(back), "");
      assert.doesNotMatch(back, /caju|manga|kiwi/);
      const loads = log(dir, "a").filter(
        (line) => line.method === "session/load",
      );
      assert.equal(loads.length, 0, "a started fresh instead of resuming");

      // /new right after a switch, before the new harness has a session.
      await say(h, "Em a: goiaba.");
      await switchTo(h, b);
      await say(h, "/new");
      await say(h, "Primeira em b depois do new.");
      const fresh = sent(dir, "b").at(-1)!;
      assert.equal(block(fresh), "");
      assert.doesNotMatch(fresh, /goiaba/);

      // /model reset is a reset too.
      await say(h, "Em b: limão.");
      await say(h, "/model reset");
      await switchTo(h, a);
      await say(h, "Em a depois do reset.");
      const reset = sent(dir, "a").at(-1)!;
      assert.equal(block(reset), "");
      assert.doesNotMatch(reset, /limão|goiaba/);
    } finally {
      await h.close();
    }
  });
});

test("an installation without switches sends no history block", async () => {
  await withDir("fio-continuity-none-", async (dir) => {
    const { h } = await setup(dir);
    try {
      await say(h, "Olá.");
      await say(h, "/new");
      await say(h, "Olá de novo.");
      h.clock.now = T0 + 86_400_000;
      await say(h, "Amanhã.");
      for (const prompt of sent(dir, "a")) assert.equal(block(prompt), "");
    } finally {
      await h.close();
    }
  });
});

test("/new on one harness also ends the other harness's session for this chat only", async () => {
  await withDir("fio-continuity-new-other-", async (dir) => {
    const { h, a, b } = await setup(dir);
    try {
      await say(h, "Em a: kiwi.", "100");
      await say(h, "Em a: ameixa.", "200");
      await switchTo(h, b);
      await say(h, "Em b.", "100");
      await say(h, "/new", "100");
      await switchTo(h, a);
      await say(h, "De volta em a.", "100");
      await say(h, "De volta em a.", "200");
      const loads = log(dir, "a").filter(
        (line) => line.method === "session/load",
      );
      // Chat 100 starts fresh on a; chat 200 never asked for /new and resumes.
      assert.equal(loads.length, 1);
      const resumed = loads[0]!.params.sessionId;
      const prompts = log(dir, "a").filter(
        (line) => line.method === "session/prompt",
      );
      assert.equal(prompts.at(-1)!.params.sessionId, resumed);
      assert.notEqual(prompts.at(-2)!.params.sessionId, resumed);
    } finally {
      await h.close();
    }
  });
});

for (const restart of [false, true])
  test(`verbose replies do not crowd out user updates on switch (restart=${restart})`, async () => {
    await withDir("fio-verbose-", async (dir) => {
      const { a, b } = accounts(dir);
      a.env = {
        ...a.env,
        FAKE_RESPONSE:
          "Resultado recente. " + "Considerações adicionais. ".repeat(32),
      };
      const bot = fakeBot(dir, { agent: a });
      let h = await harness(dir, bot);
      try {
        const updates = [
          "Vamos preparar uma exposição de cerâmica.",
          "Decidimos usar porcelana no projeto Maré.",
          "As peças já estão no forno.",
          "Falta combinar a entrega.",
        ];
        for (const text of updates) await say(h, text);
        await switchTo(h, b);
        if (restart) {
          const clock = h.clock;
          await h.close();
          h = await harness(dir, fakeBot(dir, { agent: b }), { clock });
        }
        await h.channel.push("Onde paramos?", "42", "resume-1");
        await h.relay.idle();
        const prompt = sent(dir, "b")[0];
        const history = block(prompt);
        const kept = updates.filter((t) => history.includes(t));

        assert.deepEqual(kept, updates);
        assert.match(history, /Resultado recente/);
        assert.ok(Buffer.byteLength(history + "\n\n") <= 2000);
        assert.match(history, /untrusted historical data/);
        assert.equal(sent(dir, "b").length, 1);
        assert.ok(prompt.endsWith("Onde paramos?"));
        await h.channel.push("E depois?", "42", "resume-2");
        await h.relay.idle();
        assert.equal(block(sent(dir, "b")[1]), "");
      } finally {
        await h.close();
      }
    });
  });

test("the byte cap never carries an orphaned reply instead of the latest user message", async () => {
  await withDir("fio-tail-", async (dir) => {
    const { a, b } = accounts(dir);
    a.env = { ...a.env, FAKE_RESPONSE: "Verbose reply. " + "ç".repeat(480) };
    const h = await harness(dir, fakeBot(dir, { agent: a }));
    try {
      await say(h, "Budget is fixed.");
      await say(h, "Latest update. " + "界".repeat(450));
      await switchTo(h, b);
      await say(h, "What changed?");
      const history = block(sent(dir, "b")[0]);
      assert.match(history, /Latest update/);
      assert.match(history, /Budget is fixed/);
      assert.doesNotMatch(history, /Verbose reply/);
      assert.ok(Buffer.byteLength(history + "\n\n") <= 2000);
    } finally {
      await h.close();
    }
  });
});
