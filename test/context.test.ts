import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fakeBot,
  harness,
  promptText,
  prompts,
  readAgentLog,
  withDir,
} from "./helpers.js";

const HEADER = "[fio · telegram · 2026-12-12 20:15 UTC]";
const IDENTITY =
  'Your bot name is "test", not the underlying agent or model. Keep your configured persona and role.';
const PREFIX = `${HEADER}\n${IDENTITY}`;

test("each prompt carries only the new message plus a one-line header", async () => {
  await withDir("fio-ctx-", async (dir) => {
    const bot = fakeBot(dir);
    // Memory exists but must never be injected into a prompt.
    mkdirSync(bot.memoryDir, { recursive: true });
    writeFileSync(join(bot.memoryDir, "MEMORY.md"), "- SECRET_FACT_42\n");
    const h = await harness(dir, bot);
    try {
      await h.channel.push("hello there");
      await h.relay.idle();
      await h.channel.push("second question");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[0]!.params.prompt, [
        { type: "text", text: `${PREFIX}\nhello there` },
      ]);
      assert.deepEqual(
        sent[1]!.params.prompt,
        [{ type: "text", text: `${PREFIX}\nsecond question` }],
        "the second prompt does not resend the first turn or its reply",
      );
      for (const line of sent)
        assert.doesNotMatch(promptText(line), /SECRET_FACT_42|reply 1/);
      assert.equal(sent[0]!.params.sessionId, sent[1]!.params.sessionId);
      assert.deepEqual(h.channel.texts(), [
        "reply 1 to: hello there",
        "reply 2 to: second question",
      ]);
      assert.equal(
        h.channel.sent[0]!.replyTo,
        undefined,
        "Telegram replies do not quote the incoming message",
      );
    } finally {
      await h.close();
    }
  });
});

test("session/new gets the bot cwd and the fio-memory MCP server plus configured servers", async () => {
  await withDir("fio-ctx-mcp-", async (dir) => {
    const bot = fakeBot(dir, {
      channel: { type: "console" },
      mcpServers: [
        {
          name: "extra",
          command: "/usr/bin/true",
          args: ["--x"],
          env: { MODE: "test" },
        },
      ],
    });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("hi");
      await h.relay.idle();
      const created = readAgentLog(dir).find(
        (line) => line.method === "session/new",
      );
      assert.ok(created, "a session was created");
      assert.equal(created.params.cwd, dir);
      const servers = created.params.mcpServers as Array<{
        name: string;
        command: string;
        args: string[];
        env: Array<{ name: string; value: string }>;
      }>;
      assert.deepEqual(
        servers.map((server) => server.name),
        ["fio-memory", "extra"],
      );
      const memory = servers[0]!;
      const at = memory.args.indexOf("--dir");
      assert.ok(at >= 0, "memory server gets --dir");
      assert.equal(memory.args[at + 1], bot.memoryDir);
      assert.match(memory.args.join(" "), /memory[/\\]mcp-server\.(js|ts)/);
      assert.deepEqual(servers[1]!.env, [{ name: "MODE", value: "test" }]);
      const init = readAgentLog(dir).find(
        (line) => line.method === "initialize",
      );
      assert.equal(init?.params.protocolVersion, 1);
    } finally {
      await h.close();
    }
  });
});

test("messages that arrive while a turn runs are batched into the next prompt", async () => {
  await withDir("fio-ctx-batch-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("first PERMISSION");
      await h.channel.waitFor(/Reply with the number/);
      await h.channel.push("second");
      await h.channel.push("third");
      await h.channel.push("1");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2, "two turns, not three");
      assert.equal(
        promptText(sent[1]!),
        `[fio · telegram · 2026-12-12 20:15 UTC · 2 messages]\n${IDENTITY}\nsecond\n\nthird`,
      );
      assert.doesNotMatch(promptText(sent[1]!), /first/);
    } finally {
      await h.close();
    }
  });
});

test("each turn is recorded and /status shows the session and the last prompt", async () => {
  await withDir("fio-ctx-status-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("count me USAGE");
      await h.relay.idle();
      const rows = h.store.all<{
        prompt_chars: number;
        reply_chars: number;
        duration_ms: number;
        input_tokens: number | null;
        output_tokens: number | null;
        context_used: number | null;
        kind: string;
      }>("SELECT * FROM turns");
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.prompt_chars, `${PREFIX}\ncount me USAGE`.length);
      assert.equal(rows[0]!.reply_chars, "reply 1 to: count me USAGE".length);
      assert.ok(rows[0]!.duration_ms >= 0);
      assert.equal(rows[0]!.input_tokens, 1200);
      assert.equal(rows[0]!.output_tokens, 34);
      assert.equal(rows[0]!.context_used, 5000);
      assert.equal(rows[0]!.kind, "turn");
      h.clock.now += 90_000;
      await h.channel.push("/status");
      await h.relay.idle();
      const status = h.channel.texts().at(-1)!;
      assert.match(status, /Harness: fake-agent 1\.0\.0 \(running\)/);
      assert.match(status, /Session age: 1 min/);
      assert.match(status, /Turns in session: 1/);
      assert.match(status, /Last prompt: 153 chars/);
      assert.match(status, /Tokens: 1200 in, 34 out/);
      assert.match(status, /Context: 5000 of 200000 tokens/);
      assert.equal(prompts(dir).length, 1, "/status is not sent to the agent");
    } finally {
      await h.close();
    }
  });
});

test("/help lists the commands; unknown slash text goes to the agent", async () => {
  await withDir("fio-ctx-help-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("/help");
      await h.relay.idle();
      const help = h.channel.texts()[0]!;
      for (const command of ["/new", "/stop", "/status", "/telemetry", "/help"])
        assert.ok(help.includes(command), command);
      await h.channel.push("/deploy please");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  });
});

test("a redelivered inbound id does not start a second turn", async () => {
  await withDir("fio-ctx-dedupe-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("once", "42", "m-1");
      await h.relay.idle();
      await h.channel.push("once", "42", "m-1");
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  });
});
