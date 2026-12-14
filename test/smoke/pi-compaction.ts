import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { harness as preset } from "../../src/harnesses.js";
import { fakeBot, harness, withDir } from "../helpers.js";
const root = process.env.FIO_SMOKE_DIR;
assert(
  root && isAbsolute(root),
  "Set FIO_SMOKE_DIR to a disposable Pi smoke install",
);
const pi = preset(join(root, "data"), "pimcp");
assert(
  pi.installed(),
  "Install the disposable pimcp preset first; see docs/pi-compaction.md",
);

async function measure(enabled: boolean) {
  let bytes = 0;
  let archive = false,
    recent = false,
    marker = false;
  let summaries = 0;
  let maxSummaryTools = 0;
  await withDir("pi-compact-", async (dir) => {
    const home = join(dir, "home"),
      agent = join(home, ".pi", "agent"),
      cwd = join(dir, "work");
    mkdirSync(agent, { recursive: true });
    mkdirSync(cwd);
    let unlock!: () => void;
    const gate = new Promise<void>((r) => {
      unlock = r;
    });
    let blocked = false;
    let calls = 0;
    const server = createServer(async (req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const text = JSON.stringify(body.messages);
      const summary = text.includes(
        "You are a context summarization assistant",
      );
      const last = JSON.stringify(body.messages.at(-1));
      const kind = summary
        ? "summary"
        : last.includes("NEXT_77")
          ? "next"
          : last.includes("TRIGGER_22")
            ? "trigger"
            : last.includes("TAIL_42")
              ? "tail"
              : "seed";
      console.log(
        enabled,
        kind,
        Buffer.byteLength(text),
        body.tools?.length ?? 0,
      );
      if (summary && !enabled) throw new Error("Unexpected control compaction");
      if (summary) {
        summaries++;
        maxSummaryTools = Math.max(maxSummaryTools, body.tools?.length ?? 0);
        blocked = true;
        await gate;
      }
      if (kind === "next") {
        assert.equal(bytes, 0, "duplicate follow-up inference");
        bytes = Buffer.byteLength(text);
        archive = text.includes("ARCHIVE_41");
        recent = text.includes("RECENT_25");
        marker = text.includes("SUMMARY_91");
      }
      const content = summary
        ? "SUMMARY_91"
        : kind === "seed"
          ? "ARCHIVE_41 " + "bulk ".repeat(4000)
          : kind === "tail"
            ? "RECENT_25 " + "tail ".repeat(300)
            : kind === "trigger"
              ? "READY_88"
              : "DONE_94"; // The fixture forces the threshold, independently of actual text length.
      const tokens = kind === "trigger" ? 31500 : 1000;
      const base = {
        id: "chatcmpl-" + ++calls,
        object: "chat.completion.chunk",
        created: 0,
        model: "local",
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of [
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: tokens,
            completion_tokens: 5,
            total_tokens: tokens + 5,
          },
        },
      ])
        res.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    writeFileSync(
      join(agent, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            api: "openai-completions",
            apiKey: "fixture",
            models: [
              {
                id: "local",
                name: "Local",
                contextWindow: 32768,
                maxTokens: 2048,
              },
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(agent, "settings.json"),
      JSON.stringify({
        defaultProvider: "fixture",
        defaultModel: "local",
        compaction: { enabled, reserveTokens: 4096, keepRecentTokens: 128 },
      }),
    );
    const bot = fakeBot(dir);
    Object.assign(bot.agent, pi.agent, {
      cwd,
      env: {
        ...pi.agent.env,
        HOME: home,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
    });
    const h = await harness(dir, bot).catch((error) => {
      server.close();
      throw error;
    });
    const notices: AbortSignal[] = [];
    Object.assign(h.channel, {
      showCompaction: async (_chatId: string, signal: AbortSignal) => {
        notices.push(signal);
      },
    });
    try {
      await h.channel.push("SEED_00");
      await h.relay.idle();
      await h.channel.push("TAIL_42");
      await h.relay.idle();
      await h.channel.push("TRIGGER_22");
      if (enabled) {
        for (let i = 0; i < 200 && !blocked; i++) await delay(25);
        assert(blocked);
      } else await h.relay.idle();
      await h.channel.push("NEXT_77");
      if (enabled) {
        await delay(600);
        console.log(
          "while held",
          bytes,
          h.channel.texts().map((t) => t.slice(0, 10)),
        );
        assert.equal(notices.length, 1);
        assert.equal(notices[0].aborted, false);
        assert.equal(bytes, 0);
        assert(!h.channel.texts().includes("READY_88"));
        unlock();
      }
      await h.relay.idle();
      assert.deepEqual(h.channel.texts().slice(-2), ["READY_88", "DONE_94"]);
      assert.equal(notices.length, Number(enabled));
      if (enabled) assert(notices[0].aborted);
      assert.equal(archive, !enabled);
      assert.equal(marker, enabled);
      assert(recent);
      assert.equal(summaries > 0, enabled);
      assert.equal(maxSummaryTools, 0);
    } finally {
      unlock();
      await h.close();
      server.close();
      server.closeAllConnections();
    }
  });
  return bytes;
}
// Same prompts and scripted usage on each side. Compare message bytes, not model tokens.
const before = await measure(false),
  after = await measure(true);
console.log({ before, after });
assert(after > 0 && after < before);
