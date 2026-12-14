import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import { http, SECRET, startHttpMcp, stdio } from "./fixtures/mcp-fakes.js";
import { FakeChannel, fakeBot, T0, withDir } from "./helpers.js";

test("/status shows each configured MCP server's real state without secrets, and never blocks other commands", async () => {
  await withDir("fio-mcp-status-", async (dir) => {
    const denied = await startHttpMcp("401");
    const slow = await startHttpMcp("hang");
    const log = join(dir, "stdio.log");
    const targets: Record<string, string> = {
      "https://denied.example/mcp": denied.url,
      "https://slow.example/mcp": slow.url,
    };
    // Config only accepts public HTTPS. Route those hosts to the local fakes.
    const fetchImpl: typeof fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      return fetch(targets[url] ?? url, init);
    };
    const bot = fakeBot(dir, {
      mcpServers: [
        stdio("notes", "ok", log),
        stdio("crashy", "exit"),
        { ...http("docs", "https://denied.example/mcp") },
        { ...http("slow", "https://slow.example/mcp") },
      ],
    });
    const store = new Store(":memory:");
    const channel = new FakeChannel("telegram");
    const logs: string[] = [];
    const line = (...parts: unknown[]) =>
      logs.push(parts.map(String).join(" "));
    const clock = { now: T0 };
    const relay = new Relay({
      bot,
      channel,
      store,
      now: () => clock.now,
      env: { FAKE_MCP_TOKEN: SECRET, FAKE_MCP_KEY: SECRET + "-key" },
      log: { info: line, warn: line, error: line },
      mcpHealth: { fetch: fetchImpl, timeoutMs: 1500 },
    });
    await relay.start();
    try {
      const started = Date.now();
      await channel.push("/status");
      await channel.push("/help");
      assert.ok(Date.now() - started < 1000, "/status must not hold the chat");
      assert.match(channel.texts()[0]!, /\/status/, "help answered first");
      await relay.idle();
      const status = channel.texts().at(-1)!;
      const mcp = status.split("\n").filter((l) => /^(Tools|MCP)|^• /.test(l));
      assert.deepEqual(mcp, [
        "Tools: unknown until a session starts; harness built-ins are not reported",
        "MCP servers:",
        "• Server 1: connected (2 tools)",
        "• Server 2: failed to start",
        "• Server 3: needs sign-in (access was refused)",
        "• Server 4: no answer within 2 s",
      ]);
      for (const text of [status, ...logs]) {
        assert.doesNotMatch(text, /sk-test|Bearer|x-api-key|fatal|token=/i);
        assert.doesNotMatch(text, /127\.0\.0\.1|example\/mcp/);
      }
      assert.ok(!denied.methods.includes("tools/call"));

      // A repeated /status reuses the recent check instead of reconnecting.
      const before = denied.headers.length;
      await channel.push("/status");
      await relay.idle();
      assert.equal(channel.texts().at(-1), status);
      assert.equal(denied.headers.length, before);
      clock.now += 60_000;
      await channel.push("/status");
      await relay.idle();
      assert.ok(denied.headers.length > before, "checks again later");
    } finally {
      await relay.stop();
      store.close();
      await denied.close();
      await slow.close();
    }
  });
});

test("after a session starts, /status lists only Fio's own tools as available and reports a crashing MCP server as failed", async () => {
  await withDir("fio-mcp-status-", async (dir) => {
    const bot = fakeBot(dir, { mcpServers: [stdio("crashy", "exit")] });
    const store = new Store(":memory:");
    const channel = new FakeChannel("telegram");
    const relay = new Relay({
      bot,
      channel,
      store,
      now: () => T0,
      env: { FAKE_MCP_TOKEN: SECRET },
    });
    await relay.start();
    try {
      await channel.push("hello");
      await relay.idle();
      await channel.push("/status");
      await relay.idle();
      const status = channel.texts().at(-1)!;
      const tools = status.split("\n").find((l) => l.startsWith("Tools:"))!;
      assert.match(tools, /^Tools: MCP fio-memory\b/);
      assert.doesNotMatch(tools, /crashy/);
      assert.match(status, /\nMCP servers:\n• Server 1: failed to start$/m);
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("setup mcp --check runs a real handshake per server and prints no secrets; --list still launches nothing", async () => {
  await withDir("fio-mcp-check-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const log = join(dir, "stdio.log");
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "demo",
            channel: { type: "console" },
            agent: { command: "example" },
            mcp_servers: [stdio("notes", "ok", log), stdio("crashy", "exit")],
          },
        ],
      }),
    );
    const setup = (flag: string) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/main.ts",
          "setup",
          "mcp",
          "--config",
          file,
          "--bot",
          "demo",
          flag,
        ],
        {
          env: {
            PATH: process.env.PATH,
            TMPDIR: process.env.TMPDIR,
            FAKE_MCP_TOKEN: SECRET,
          },
          encoding: "utf8",
          timeout: 20_000,
        },
      );
    const listed = setup("--list");
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stdout, '"notes" stdio\n"crashy" stdio\n');
    assert.equal(existsSync(log), false, "--list never starts a server");
    const checked = setup("--check");
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(
      checked.stdout,
      '"notes" connected (2 tools)\n"crashy" failed to start\n',
    );
    assert.doesNotMatch(
      checked.stdout + checked.stderr,
      /sk-test|fatal|token=/,
    );
    assert.doesNotMatch(readFileSync(log, "utf8"), /tools\/call/);
  });
});
