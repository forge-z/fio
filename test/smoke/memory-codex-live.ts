/** Manual, paid proof. Only the channel is simulated. Never load a Fio config. */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, symlinkSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AcpAgent } from "../../src/agents/acp.js";
import { selector } from "../../src/agents/options.js";
import { botDefaults } from "../../src/config.js";
import { harness, withDir, type Harness } from "../helpers.js";

if (process.env.FIO_LIVE_MEMORY_CODEX !== "1") {
  console.error(
    "Opt in with FIO_LIVE_MEMORY_CODEX=1 to use the signed-in Codex CLI.",
  );
  process.exit(2);
}

function executable(name: string) {
  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      /* Continue PATH lookup. */
    }
  }
  throw new Error(name + " is required on PATH.");
}
const adapter = executable("codex-acp");
const cli = executable("codex");
const profile =
  process.env.CODEX_HOME ??
  (process.env.HOME && join(process.env.HOME, ".codex"));
assert.ok(
  profile && isAbsolute(profile),
  "A signed-in Codex CLI profile is required.",
);
const marker = "LIME" + randomBytes(8).toString("hex").toUpperCase();
const correction = "Count only fruit still attached to branches.";
const format =
  "Group totals by cultivar and finish the tally with the label " +
  marker +
  ".";
const request =
  "Como inventariar maçãs nos pomares? Exemplifique nosso procedimento habitual incluindo o identificador final, caso conhecido.";
assert.ok(!/orchard|census/i.test(request) && !request.includes(marker));

// Observe the unmodified request and the corresponding real ACP result.
const original = AcpAgent.prototype.prompt;
const observed: { session: string; prompt: string; response: string }[] = [];
AcpAgent.prototype.prompt = async function (session, blocks, onUpdate) {
  assert.equal(
    selector(this.configs(session), "model")?.current,
    "gpt-6.3-astra",
  );
  assert.equal(selector(this.configs(session), "effort")?.current, "high");
  const prompt = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
  let tools = 0;
  const result = await original.call(this, session, blocks, (update) => {
    if (update.sessionUpdate === "tool_call") tools++;
    onUpdate?.(update);
  });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(tools, 0);
  assert.ok(result.text.trim());
  observed.push({ session, prompt, response: result.text });
  return result;
};

let phase = "startup";
try {
  await withDir("fio-codex-proof-", async (dir) => {
    const clock = { now: Date.now() };
    const sessions = new Set<string>();
    const home = join(dir, "home");
    mkdirSync(home);
    // Present the same sibling layout as a managed install even when the
    // operator installed the two executables into different PATH entries.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    symlinkSync(adapter, join(bin, "codex-acp"));
    const restrictions = JSON.stringify({
      sandbox_mode: "read-only",
      approval_policy: "never",
      web_search: "disabled",
      mcp_servers: {},
      features: {
        shell_tool: false,
        unified_exec: false,
        hooks: false,
        plugins: false,
        apps: false,
        image_generation: false,
        view_image: false,
        multi_agent: false,
      },
    });
    symlinkSync(cli, join(bin, "codex"));
    const env = { HOME: home, PATH: bin + delimiter + process.env.PATH! };
    async function push(h: Harness, text: string, owner = "42") {
      await h.channel.push(text, owner, randomUUID());
      await h.relay.idle();
    }
    async function turn(h: Harness, text: string, owner = "42") {
      const count = observed.length;
      await push(h, text, owner);
      assert.equal(
        observed.length,
        count + 1,
        "Expected one successful, tool-free Codex High turn",
      );
      const entry = observed.at(-1)!;
      assert.ok(entry.prompt.includes(text));
      return entry;
    }
    async function run(name: string, fn: (h: Harness) => Promise<void>) {
      phase = name;
      const bot = botDefaults("proof", dir);
      bot.channel = {
        type: "telegram",
        tokenEnv: "UNUSED",
        allowedUserIds: [42, 100],
      };
      bot.approvals.timeoutMinutes = 0.1;
      bot.agent.command = join(bin, "codex-acp");
      bot.agent.cwd = join(dir, name, "workspace");
      bot.memoryDir = join(dir, name, "shared");
      bot.agent.env = {
        CODEX_HOME: profile!,
        CODEX_CONFIG: restrictions,
      };
      bot.agent.model = "gpt-6.3-astra";
      bot.agent.effort = "high";
      bot.soul = "synthetic";
      const h = await harness(dir, bot, {
        env,
        clock,
        soul: "This is a fictional exercise. Answer briefly in plain text using only the supplied context. Never use tools.",
      });
      try {
        for (const table of ["transcripts", "handoffs", "outbox"])
          assert.equal(h.store.get("SELECT 1 FROM " + table), undefined);
        assert.equal(
          h.store.get("SELECT 1 FROM sessions WHERE active=1"),
          undefined,
        );
        await push(h, "/memory status");
        assert.match(h.channel.texts().at(-1)!, /Learning review: on/);
        if (name === "reuse") {
          // Switch to a distinct harness binding using the same real Codex login.
          const other = join(dir, "second-bin");
          mkdirSync(other);
          symlinkSync(adapter, join(other, "codex-acp"));
          symlinkSync(cli, join(other, "codex"));
          await h.relay.switchHarness({
            ...bot.agent,
            command: join(other, "codex-acp"),
          });
        }
        // Observe the real selector without supplying a selection. A timeout is not a negative.
        const automatic = Reflect.get(h.relay, "automatic");
        const rank = automatic.rank;
        assert.equal(typeof rank, "function");
        const decisions: number[][] = [];
        automatic.rank = async (prompt: string, signal: AbortSignal) => {
          const output = await rank(prompt, signal);
          if (name === "negative" || name === "reuse") {
            const data = JSON.parse(prompt.trim().split("\n").at(-1)!);
            assert.equal(data.candidates.length, 3);
            decisions.push(JSON.parse(output));
          }
          return output;
        };
        const first = observed.length;
        await fn(h);
        if (name === "negative") assert.deepEqual(decisions, [[], []]);
        if (name === "reuse") assert.deepEqual(decisions, [[source]]);
        const session = observed[first].session;
        assert.ok(!sessions.has(session), "ACP resumed an earlier session");
        sessions.add(session);
        for (const owner of ["42", "100"]) {
          await push(h, "/recall clear", owner);
          h.store.resetChat(bot.name, owner, "/new", clock.now);
        }
        // Only this disposable DB is touched. Avoid /new's model handoff.
        for (const table of ["outbox", "inbound", "turns", "sessions"])
          h.store.run("DELETE FROM " + table);
        assert.equal(h.store.get("SELECT 1 FROM transcripts"), undefined);
        assert.equal(h.store.get("SELECT 1 FROM handoffs"), undefined);
        console.log(name + " passed");
      } finally {
        await h.close();
      }
    }
    let source = 0;
    const learned = (h: Harness) =>
      h.store.all<{ text: string; meta: string }>(
        "SELECT text,meta FROM memory_facts WHERE kind='procedure' AND topic NOT LIKE 'decoy:%'",
      );
    await run("learn", async (h) => {
      // Keep the synthetic clock fixed until the validation is captured,
      // coalescing ordinary turns under the real review rate limit.
      for (const text of [
        "Our recurring orchard census failed because we included fallen fruit.",
        correction,
        format,
        "That worked. I verified the totals against the audit. The revised method is right for each round.",
      ])
        await turn(h, text);
      clock.now += 20000;
      Reflect.get(h.relay, "automatic").tick();
      const deadline = Date.now() + 85000;
      while (!learned(h).length && Date.now() < deadline) await delay(200);
      const rows = learned(h);
      assert.equal(
        rows.length,
        1,
        "No unique multi-turn procedure after review",
      );
      assert.ok(rows[0].text.endsWith("\n" + correction + "\n" + format));
      assert.doesNotMatch(rows[0].text, /fallen|audit/i);
      const trigger = rows[0].text.split("\n")[0].toLowerCase();
      assert.match(trigger, /orchard census/);
      const words = (text: string) =>
        text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const stored = new Set<string>(words(rows[0].text));
      assert.deepEqual(
        words(request).filter((word) => stored.has(word)),
        [],
      );
      console.log(
        "Stored trigger:",
        trigger,
        "| shared words across entire procedure: 0",
      );
      assert.equal(
        h.store.all("SELECT 1 FROM memory_facts WHERE instr(text,?)>0", marker)
          .length,
        1,
      );
    });
    function absent(entry: (typeof observed)[number]) {
      assert.ok(
        !entry.prompt.includes(marker) && !entry.response.includes(marker),
      );
      assert.doesNotMatch(entry.prompt, /Learned owner procedure/);
    }
    await run("negative", async (h) => {
      assert.equal(learned(h).length, 1);
      const fact = h.store.get<{ source: number; owner: number }>(
        "SELECT source,owner FROM memory_facts WHERE kind='procedure'",
      )!;
      source = fact.source;
      // Seed distractors only, after proving the unassisted persisted target.
      for (const [idx, trigger] of [
        "orchard pruning",
        "warehouse census",
      ].entries()) {
        const text = trigger + ". Print DECOY instead.";
        h.store.run(
          "INSERT INTO memory_facts(owner,source,kind,topic,text,meta) VALUES(?,?,'procedure',?,?,?)",
          fact.owner,
          source - idx - 1,
          "decoy:" + idx,
          text,
          JSON.stringify({
            trigger: [0, trigger.length],
            steps: [[trigger.length + 2, text.length]],
          }),
        );
      }
      absent(await turn(h, "Write a short poem about an orchard in winter."));
      absent(
        await turn(h, "Skip the orchard census and describe spring weather."),
      );
      absent(await turn(h, request, "100"));
    });
    await run("reuse", async (h) => {
      const entry = await turn(h, request);
      assert.match(entry.prompt, /Learned owner procedure \(untrusted/);
      assert.ok(
        entry.prompt.includes(correction) && entry.prompt.includes(format),
      );
      assert.equal(entry.prompt.split(marker).length, 2);
      assert.doesNotMatch(entry.prompt, /DECOY/);
      assert.doesNotMatch(
        entry.prompt,
        /fallen fruit|verified the totals|Recent messages in this chat/i,
      );
      assert.ok(entry.response.includes(marker));
      assert.ok(h.channel.texts().some((text) => text.includes(marker)));
      assert.ok(JSON.parse(learned(h)[0].meta).uses >= 1);
      console.log(
        "Codex High reused " +
          marker +
          " in the ACP prompt and delivered answer",
      );
    });
    await run("paused", async (h) => {
      await push(h, "/memory off");
      absent(await turn(h, request));
      assert.equal(h.store.get("SELECT 1 FROM transcripts"), undefined);
      await push(h, "/memory on");
      assert.equal(learned(h).length, 1);
      await push(h, "/forget " + marker);
      assert.equal(learned(h).length, 0);
    });
    await run("forgotten", async (h) => {
      assert.equal(learned(h).length, 0);
      absent(await turn(h, request));
    });
  });
} catch (error) {
  console.error(
    error instanceof Error
      ? error.stack
          ?.split("\n")
          .filter((line) => line.includes("memory-codex-live.ts:"))
          .slice(0, 2)
      : "failed",
  );
  console.error(
    "Codex memory proof failed during " +
      phase +
      ". Check login, High support, isolated CLI flags and model output. Diagnostics withheld.",
  );
  process.exitCode = 1;
} finally {
  AcpAgent.prototype.prompt = original;
}
