import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkMcpServers } from "../src/agents/mcp-health.js";
import { runtimeServers } from "../src/agents/mcp.js";
import type { McpServerConfig } from "../src/config.js";
import { createSchedule, scheduleHistory } from "../src/schedule/schedules.js";
import { newRef } from "../src/secrets.js";
import { answer, http, SECRET } from "./fixtures/mcp-fakes.js";
import {
  fakeBot,
  harness,
  prompts,
  promptText,
  readAgentLog,
  T0,
  TSX,
  withDir,
} from "./helpers.js";

function probe(dir: string, name: string, ref: string) {
  return {
    name,
    command: process.execPath,
    args: [
      "--import",
      TSX,
      fileURLToPath(new URL("./fixtures/fake-mcp.ts", import.meta.url)),
      "stdio",
      join(dir, name + ".log"),
      name,
    ],
    env: { KEY: "prefix-${TOKEN}-${" + ref + "}" },
  };
}
function calls(dir: string, name: string) {
  const path = join(dir, name + ".log");
  return existsSync(path)
    ? (readFileSync(path, "utf8").match(/tools\/call/g)?.length ?? 0)
    : 0;
}
const secrets =
  /sk_live_exampleSecret123|sk-test|FIO_SAVED|TOKEN|MISSING|prefix-|example\/mcp|synthetic-secret/;
const warning = /MCP.*unavailable/i;
const caps = { mcpCapabilities: { http: true } };

for (const first of [true, false])
  test(
    "unavailable MCP " +
      (first ? "first" : "last") +
      " leaves the other callable and recovers on /new",
    () =>
      withDir("fio-isolate-", async (dir) => {
        const servers = [
          probe(dir, "broken", "MISSING"),
          probe(dir, "healthy", "TOKEN"),
        ];
        if (!first) servers.reverse();
        const env: Record<string, string> = { TOKEN: SECRET };
        const h = await harness(
          dir,
          fakeBot(dir, { mcpServers: servers }, { FAKE_PROBE_MCP: "1" }),
          { env },
        );
        const send = async (text: string) => {
          await h.channel.push(text);
          await h.relay.idle();
        };
        try {
          await send("check");
          assert.equal(calls(dir, "healthy"), 1);
          assert.ok(!existsSync(join(dir, "broken.log")));
          assert.match(
            JSON.stringify(
              readAgentLog(dir).find((r) => r.method === "probe/result"),
            ),
            /probe healthy recorded test/,
          );
          assert.match(h.channel.texts().join("\n"), warning);
          assert.match(h.channel.texts().join("\n"), /reply 1/);
          await send("/status");
          const status = h.channel.texts().at(-1)!;
          assert.match(
            status,
            new RegExp(`Server ${first ? 1 : 2}: .*unavailable`, "i"),
          );
          assert.match(
            status,
            new RegExp(`Server ${first ? 2 : 1}: connected`),
          );
          assert.equal(calls(dir, "healthy"), 1);
          assert.ok(!existsSync(join(dir, "broken.log")));
          env.MISSING = SECRET;
          await send("/new");
          await send("again");
          await send("/status");
          assert.equal(calls(dir, "healthy"), 2);
          assert.equal(calls(dir, "broken"), 1);
          assert.match(
            h.channel.texts().at(-1)!,
            new RegExp(`Server ${first ? 1 : 2}: connected`),
          );
          assert.equal(
            h.channel
              .texts()
              .filter((s) => !s.includes("Bot:") && warning.test(s)).length,
            1,
          );
          assert.doesNotMatch(
            JSON.stringify([h.logs, h.channel.sent, prompts(dir)]),
            secrets,
          );
        } finally {
          await h.close();
        }
      }),
  );

test("all credentials down: retain built-ins, no partial HTTP specs or leaked diagnostics on new/load", () =>
  withDir("fio-down-", async (dir) => {
    const servers: McpServerConfig[] = [
      {
        type: "http",
        name: "oauth\n" + SECRET,
        bearerEnv: newRef("oauth", "test"),
        headersEnv: {},
        url: "https://mcp.executor.sh/mcp",
      },
      {
        type: "http",
        name: "sk_live_exampleSecret123",
        bearerEnv: newRef("executor", "test"),
        headersEnv: {},
        url: "https://mcp.executor.sh/mcp",
      },
      http("missing-header", "https://example/mcp"),
      {
        type: "http",
        name: "missing-bearer",
        bearerEnv: "MISSING",
        headersEnv: { key: "TOKEN" },
        url: "https://example/mcp",
      },
      probe(dir, "bad", "EMPTY"),
    ];
    const env = { FAKE_MCP_TOKEN: SECRET, TOKEN: SECRET, EMPTY: "  " };
    const h = await harness(
      dir,
      fakeBot(dir, { mcpServers: servers }, { FAKE_HTTP: "1" }),
      { env },
    );
    try {
      for (const action of ["hello", "continue"]) {
        await h.channel.push(action);
        await h.relay.idle();
        await h.relay.closeAgents();
      }
      await h.channel.push("/status");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /unavailable.*sign-in/i);
      const opened = readAgentLog(dir).filter((r) =>
        ["session/new", "session/load"].includes(r.method),
      );
      assert.deepEqual(
        opened.map((r) => r.method),
        ["session/new", "session/load"],
      );
      for (const r of opened)
        assert.deepEqual(
          (r.params.mcpServers as { name: string }[]).map((s) => s.name),
          ["fio-memory", "fio-schedule"],
        );
      assert.equal(prompts(dir).length, 2);
      assert.match(h.channel.texts().join("\n"), warning);
      assert.doesNotMatch(
        JSON.stringify([h.channel.sent, h.logs, opened]),
        secrets,
      );
      for (const server of servers)
        await assert.rejects(runtimeServers([server], caps, env, dir));
    } finally {
      await h.close();
    }
  }));

test("credential isolation never hides security checks, missing HTTP capability or cancellation", () =>
  withDir("fio-strict-", async (dir) => {
    const remote = {
      type: "http" as const,
      name: "remote",
      url: "https://example/mcp",
      bearerEnv: "MISSING",
      headersEnv: {},
    };
    const options = { onUnavailable: () => assert.fail("should stay fatal") };
    await assert.rejects(
      runtimeServers([remote], {}, {}, dir, options),
      /mcpCapabilities/,
    );
    await assert.rejects(
      runtimeServers(
        [{ ...remote, bearerEnv: newRef("oauth", "test") }],
        caps,
        {},
        dir,
        options,
      ),
      /MCP credential/,
    );
    await assert.rejects(
      runtimeServers(
        [{ ...remote, headersEnv: { key: "EXA_API_KEY" } }],
        caps,
        {},
        dir,
        options,
      ),
      /web/,
    );
    await assert.rejects(
      runtimeServers(
        [probe(dir, "unsafe", "EXA_API_KEY")],
        caps,
        {},
        dir,
        options,
      ),
      /web/,
    );
    await assert.rejects(
      runtimeServers(
        [{ ...remote, headersEnv: { key: "BAD" } }],
        caps,
        { BAD: "bad\nheader" },
        dir,
        options,
      ),
      /Invalid MCP header/,
    );
    await assert.rejects(
      runtimeServers([], caps, {}, dir, {
        ...options,
        signal: AbortSignal.abort(),
      }),
      { name: "AbortError" },
    );
  }));

const missingNotice =
  "MCP credentials are unavailable for server 1 in /status. Check this bot's MCP settings.";
for (const response of [
  "report",
  "report: Report any part of the task you could not complete.",
  "Report any part of the task you could not complete. report follows",
  "report\n```\n" + missingNotice + "\n```",
  missingNotice + "\nReport any part of the task you could not complete.",
  "check both",
  "incomplete",
  "reject",
  missingNotice +
    " check both Report any part of the task you could not complete.",
  "NOTHING",
  missingNotice,
  missingNotice + " NOTHING",
  "check both " + missingNotice,
  missingNotice + "\nNOTHING",
  missingNotice + " Report any part of the task you could not complete.",
])
  test(
    "cron retains healthy tools and separates missing MCP access from its outcome for " +
      response,
    () =>
      withDir("fio-cron-mcp-", async (dir) => {
        const servers = [
          probe(dir, "broken", "MISSING"),
          probe(dir, "healthy", "TOKEN"),
        ];
        const h = await harness(
          dir,
          fakeBot(
            dir,
            { mcpServers: servers },
            {
              FAKE_PROBE_MCP: "1",
              FAKE_RESPONSE: response,
              FAKE_REJECT_MCP: response === "reject" ? "1" : "",
              FAKE_INCOMPLETE: response === "incomplete" ? "1" : "",
            },
          ),
          { env: { TOKEN: SECRET } },
        );
        const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
        try {
          createSchedule(
            h.store,
            scope,
            response.startsWith(missingNotice + " check both")
              ? response.slice(missingNotice.length + 1)
              : "check both",
            { afterMinutes: 1 },
            T0,
            {},
          );
          h.clock.now += 60000;
          await h.relay.tick();
          await h.relay.tick();
          const [row] = scheduleHistory(h.store, scope, 1);
          if (["reject", "incomplete", "check both"].includes(response)) {
            assert.equal(row.state, "failed");
            assert.equal(row.result, null);
            assert.match(row.error!, warning);
            assert.equal(h.channel.sent.length, 1);
            assert.match(h.channel.texts()[0], /failed/);
          } else if (response === "NOTHING") {
            assert.equal(row.state, "failed");
            assert.equal(row.result, null);
            assert.match(row.error!, /^Agent returned no completion report\./);
            assert.match(row.error!, warning);
            assert.deepEqual(h.channel.texts(), [
              "Agent task #1 failed. Check /crons history.",
            ]);
          } else {
            assert.equal(row.state, "succeeded");
            assert.equal(row.result, response);
            assert.equal(row.error, null);
            assert.equal(h.channel.sent.length, 1);
          }
          if (response === "reject") {
            assert.equal(prompts(dir).length, 0);
            assert.equal(
              readAgentLog(dir).filter((r) => r.method === "session/new")
                .length,
              1,
            );
            return;
          }
          assert.equal(prompts(dir).length, 1);
          assert.match(promptText(prompts(dir)[0]), warning);
          assert.equal(calls(dir, "healthy"), 1);
          assert.ok(!existsSync(join(dir, "broken.log")));
          assert.doesNotMatch(
            JSON.stringify([h.channel.sent, h.logs, row, prompts(dir)]),
            secrets,
          );
        } finally {
          await h.close();
        }
      }),
  );

test("two bots with the same MCP name do not share availability or credentials", () =>
  withDir("fio-bots-", async (dir) => {
    const servers = [probe(dir, "shared", "OTHER")];
    const a = await harness(dir, fakeBot(dir, { mcpServers: servers }), {
      env: { TOKEN: SECRET },
    });
    const b = await harness(
      dir,
      fakeBot(
        dir,
        { name: "other", mcpServers: servers },
        { FAKE_PROBE_MCP: "1" },
      ),
      { store: a.store, env: { TOKEN: SECRET, OTHER: "ok" } },
    );
    try {
      await Promise.all(
        [a, b].map(async (h) => {
          await h.channel.push("hi");
          await h.relay.idle();
        }),
      );
      assert.match(a.channel.texts().join("\n"), warning);
      assert.doesNotMatch(b.channel.texts().join("\n"), warning);
      assert.equal(calls(dir, "shared"), 1);
    } finally {
      await b.close();
      await a.close();
    }
  }));

test("an ACP rejection is never retried without MCP", () =>
  withDir("fio-reject-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(
        dir,
        { mcpServers: [probe(dir, "healthy", "TOKEN")] },
        { FAKE_REJECT_MCP: "1" },
      ),
      { env: { TOKEN: SECRET } },
    );
    try {
      await h.channel.push("hi");
      await h.relay.idle();
      assert.equal(
        readAgentLog(dir).filter((r) => r.method === "session/new").length,
        1,
      );
      assert.equal(prompts(dir).length, 0);
      assert.match(h.channel.texts()[0], /could not run/i);
      assert.doesNotMatch(JSON.stringify([h.channel.sent, h.logs]), secrets);
    } finally {
      await h.close();
    }
  }));

test("health never sends incomplete HTTP requests and preserves sign-in diagnostics", () =>
  withDir("fio-health-", async (dir) => {
    const calls: string[] = [];
    const url = "https://example/mcp";
    const results = await checkMcpServers(
      [
        {
          name: "misbound",
          type: "http",
          url,
          bearerEnv: newRef("oauth", "test"),
          headersEnv: {},
        },
        http("partial", url),
        {
          name: "healthy",
          type: "http",
          url,
          bearerEnv: "FAKE_MCP_TOKEN",
          headersEnv: {},
        },
      ],
      {
        dataDir: dir,
        env: { FAKE_MCP_TOKEN: SECRET },
        fetch: async (_url, init) => {
          if (init?.method !== "POST")
            return new Response(null, { status: 405 });
          assert.equal(
            new Headers(init.headers).get("authorization"),
            "Bearer " + SECRET,
          );
          const request = JSON.parse(String(init.body));
          calls.push(request.method);
          const result = answer(request);
          return result
            ? Response.json(result)
            : new Response(null, { status: 202 });
        },
      },
    );
    assert.deepEqual(
      results.map((r) => r.health.state),
      ["signin", "setup", "connected"],
    );
    assert.deepEqual(calls, [
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  }));

test("cron timeout retains the missing MCP notice without replay", (t) =>
  withDir("fio-cron-timeout-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(dir, { mcpServers: [probe(dir, "broken", "MISSING")] }),
      { env: { TOKEN: SECRET } },
    );
    const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
    try {
      const timer = setTimeout;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      createSchedule(h.store, scope, "SLOW", { afterMinutes: 1 }, T0, {});
      h.clock.now += 60000;
      const tick = h.relay.tick();
      for (let i = 0; i < 200 && !prompts(dir).length; i++)
        await new Promise((resolve) => timer(resolve, 15));
      assert.equal(prompts(dir).length, 1);
      t.mock.timers.tick(15 * 60000);
      await tick;
      await h.relay.tick();
      const [row] = scheduleHistory(h.store, scope, 1);
      assert.equal(row.state, "failed");
      assert.match(row.error!, /timed out/i);
      assert.match(row.error!, warning);
      assert.equal(prompts(dir).length, 1);
      assert.equal(h.channel.sent.length, 1);
      assert.match(h.channel.texts()[0], /failed.*crons history/i);
    } finally {
      await h.close();
    }
  }));
