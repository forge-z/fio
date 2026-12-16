import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkMcpServers,
  describeMcpHealth,
  type McpHealthOptions,
} from "../src/agents/mcp-health.js";
import { newRef } from "../src/secrets.js";
import {
  answer,
  http,
  SECRET,
  startHttpMcp,
  stdio,
} from "./fixtures/mcp-fakes.js";
import { withDir } from "./helpers.js";

function options(dir: string, extra: Partial<McpHealthOptions> = {}) {
  return {
    env: { FAKE_MCP_TOKEN: SECRET, FAKE_MCP_KEY: SECRET + "-key" },
    dataDir: dir,
    capabilities: { mcpCapabilities: { http: true } },
    timeoutMs: 4000,
    ...extra,
  } satisfies McpHealthOptions;
}

test("an HTTP server that completes initialize and tools/list is connected with its tool count, and never sees tools/call", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const server = await startHttpMcp("ok");
    try {
      const [result] = await checkMcpServers(
        [http("docs", server.url)],
        options(dir),
      );
      assert.deepEqual(result, {
        name: "docs",
        health: { state: "connected", tools: 2 },
      });
      assert.equal(describeMcpHealth(result!.health), "connected (2 tools)");
      assert.ok(server.methods.includes("initialize"));
      assert.ok(server.methods.includes("tools/list"));
      assert.ok(!server.methods.includes("tools/call"), server.methods.join());
      // The real credential headers were sent, as in a session.
      assert.equal(server.headers[0]!.authorization, `Bearer ${SECRET}`);
      assert.equal(server.headers[0]!["x-api-key"], SECRET + "-key");
    } finally {
      await server.close();
    }
  });
});

test("MCP health marks a tool count as partial only if there are pages left at the limit", async () => {
  await withDir("fio-mcp-health-pages-", async (dir) => {
    for (const total of [0, 20, 21]) {
      let pages = 0;
      const [result] = await checkMcpServers(
        [http("paged", "https://example.invalid/mcp")],
        options(dir, {
          fetch: async (_url, init) => {
            if (init?.method !== "POST")
              return new Response(null, { status: 405 });
            const request = JSON.parse(String(init.body));
            if (request.method !== "tools/list") {
              const reply = answer(request);
              return reply
                ? Response.json(reply)
                : new Response(null, { status: 202 });
            }
            assert.equal(
              request.params?.cursor,
              pages ? String(pages) : undefined,
            );
            ++pages;
            return Response.json({
              jsonrpc: "2.0",
              id: request.id,
              result: {
                tools: total
                  ? [{ name: `tool${pages}`, inputSchema: { type: "object" } }]
                  : [],
                ...(pages < total && { nextCursor: String(pages) }),
              },
            });
          },
        }),
      );
      assert.equal(pages, total ? 20 : 1);
      assert.equal(
        describeMcpHealth(result!.health),
        `connected (${Math.min(total, 20)}${total > 20 ? "+" : ""} tools)`,
      );
    }
  });
});

test("401 and 403 mean sign-in or permission is needed, not connected", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const unauthorized = await startHttpMcp("401");
    const forbidden = await startHttpMcp("403");
    try {
      const results = await checkMcpServers(
        [http("a", unauthorized.url), http("b", forbidden.url)],
        options(dir),
      );
      assert.deepEqual(
        results.map((r) => [r.name, r.health.state]),
        [
          ["a", "unauthorized"],
          ["b", "forbidden"],
        ],
      );
      for (const { health } of results) {
        const text = describeMcpHealth(health);
        assert.doesNotMatch(text, /connected/);
        assert.doesNotMatch(text, /sk-test|Bearer|127\.0\.0\.1/);
      }
      assert.ok(!unauthorized.methods.includes("tools/list"));
    } finally {
      await unauthorized.close();
      await forbidden.close();
    }
  });
});

test("a server that never answers times out quickly", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const server = await startHttpMcp("hang");
    try {
      const started = Date.now();
      const results = await checkMcpServers(
        [http("slow", server.url), stdio("stuck", "hang")],
        options(dir, { timeoutMs: 500 }),
      );
      assert.ok(Date.now() - started < 3000, "probe must not hang");
      for (const { health } of results) {
        assert.deepEqual(health, { state: "timeout", seconds: 1 });
        assert.equal(describeMcpHealth(health), "no answer within 1 s");
      }
    } finally {
      await server.close();
    }
  });
});

test("a refused connection is a network error and an HTTP 500 is a server error", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const gone = await startHttpMcp("ok");
    const url = gone.url;
    await gone.close();
    const broken = await startHttpMcp("500");
    try {
      const results = await checkMcpServers(
        [http("gone", url), http("broken", broken.url)],
        options(dir),
      );
      assert.deepEqual(
        results.map((r) => r.health),
        [{ state: "unreachable" }, { state: "error", status: 500 }],
      );
    } finally {
      await broken.close();
    }
  });
});

test("stdio servers: a working one is connected; one that exits or cannot start failed to start", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const log = join(dir, "stdio.log");
    const results = await checkMcpServers(
      [
        stdio("notes", "ok", log),
        stdio("crashy", "exit"),
        { name: "missing", command: join(dir, "nope"), args: [], env: {} },
      ],
      options(dir),
    );
    assert.deepEqual(
      results.map((r) => [r.name, r.health]),
      [
        ["notes", { state: "connected", tools: 2 }],
        ["crashy", { state: "failed" }],
        ["missing", { state: "failed" }],
      ],
    );
    const methods = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(
      methods.filter((m) => m !== "notifications/initialized"),
      ["initialize", "tools/list"],
    );
  });
});

test("missing credentials, unsupported harnesses and package runners are reported without contacting anything", async () => {
  await withDir("fio-mcp-health-", async (dir) => {
    const server = await startHttpMcp("ok");
    const marker = join(dir, "ran");
    try {
      const results = await checkMcpServers(
        [
          {
            name: "executor",
            type: "http",
            url: server.url,
            bearerEnv: newRef("oauth", "test"),
            headersEnv: {},
          },
          {
            name: "keyless",
            type: "http",
            url: server.url,
            bearerEnv: "UNSET_MCP_TOKEN",
            headersEnv: {},
          },
          {
            name: "runner",
            command: "npx",
            args: ["-y", "some-mcp"],
            env: { MARK: marker },
          },
        ],
        options(dir),
      );
      assert.deepEqual(
        results.map((r) => r.health.state),
        ["signin", "setup", "unchecked"],
      );
      const [unsupported] = await checkMcpServers(
        [http("docs", server.url)],
        options(dir, { capabilities: {} }),
      );
      assert.equal(unsupported!.health.state, "unsupported");
      assert.deepEqual(server.methods, []);
      assert.equal(existsSync(marker), false);
    } finally {
      await server.close();
    }
  });
});

test("every health text is short, fixed and free of secrets", () => {
  const texts = [
    describeMcpHealth({ state: "connected", tools: 1 }),
    describeMcpHealth({ state: "connected", tools: 0 }),
    describeMcpHealth({ state: "unauthorized" }),
    describeMcpHealth({ state: "forbidden" }),
    describeMcpHealth({ state: "signin" }),
    describeMcpHealth({ state: "setup" }),
    describeMcpHealth({ state: "timeout", seconds: 5 }),
    describeMcpHealth({ state: "unreachable" }),
    describeMcpHealth({ state: "failed" }),
    describeMcpHealth({ state: "error", status: 500 }),
    describeMcpHealth({ state: "error" }),
    describeMcpHealth({ state: "unsupported" }),
    describeMcpHealth({ state: "unchecked" }),
  ];
  assert.equal(texts[0], "connected (1 tool)");
  assert.equal(texts[1], "connected (0 tools)");
  for (const text of texts.slice(2))
    assert.doesNotMatch(text, /^connected/, text);
  assert.equal(new Set(texts).size, texts.length);
  for (const text of texts) assert.ok(text.length < 80, text);
});
