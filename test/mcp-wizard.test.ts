import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withDir } from "./helpers.js";
import { parseConfig } from "../src/config.js";
import { runtimeServers } from "../src/agents/mcp.js";
import { newRef, saveSecrets } from "../src/secrets.js";
import { parseDocument, stringify, type YAMLMap } from "yaml";
import { mcpMenu } from "../src/mcp-wizard.js";
import { MCP_OAUTH_REDIRECT_URI, EXECUTOR_MCP_URL } from "../src/mcp-oauth.js";

const link = "https://custom.example/mcp?connection=demo";
const issuer = "https://login.example";
const mockResponses = [
  { resource: link, authorization_servers: [issuer] },
  {
    issuer,
    authorization_endpoint: issuer + "/authorize",
    token_endpoint: issuer + "/token",
    registration_endpoint: issuer + "/register",
  },
  { client_id: "sample-client" },
  {
    access_token: "sample-access",
    refresh_token: "sample-refresh",
    expires_in: 3600,
  },
  {
    access: { kind: "connection", id: "demo" },
    organization: { id: "org" },
    mode: "native",
  },
];
function fixture(t: TestContext) {
  const doc = parseDocument(
    "name: demo\nmcp_servers:\n  - name: executor # preserve\n    command: private-program\n  - name: legacy\n    type: http\n    url: https://legacy.example/mcp\n    bearer_env: OLD_KEY\n",
  );
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const prompts: string[] = [];
  const reads: Array<{ prompt: string; hidden?: boolean }> = [];
  const fallbacks: (string | undefined)[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return Response.json(mockResponses[requests.length - 1]);
  };
  const secrets = new Map<string, string>();
  async function run(...lines: string[]) {
    const take = () => {
      const line = lines.shift();
      assert.notEqual(line, undefined);
      return line!;
    };
    const result = await mcpMenu(
      {
        ask: async (label: string, fallback?: string) => {
          prompts.push(label);
          fallbacks.push(fallback);
          return take();
        },
        read: async (prompt, hidden, _cancel, display) => {
          if (hidden === false) {
            assert.equal(display?.publicUrl?.(link), link);
            for (const invalid of [
              link + "&token=example",
              link.replace("https://", "https://user:pass@"),
              MCP_OAUTH_REDIRECT_URI + "?code=example&state=example",
            ])
              assert.equal(display?.publicUrl?.(invalid), undefined);
          }
          reads.push({ prompt, hidden });
          prompts.push(prompt);
          const value = take();
          if (value !== "callback") return value;
          const url = new URL(
            prompt.match(/https:\/\/login.example\/authorize\?\S+/)![0],
          );
          return (
            MCP_OAUTH_REDIRECT_URI +
            "?code=sample-code&state=" +
            url.searchParams.get("state")
          );
        },
      },
      doc.contents as YAMLMap,
      secrets,
      { lookupHost: async () => [{ address: "93.184.216.34" }], fetchImpl },
    );
    assert.deepEqual(lines, []);
    return result;
  }
  return {
    doc,
    secrets,
    logs,
    prompts,
    reads,
    fallbacks,
    run,
    requests,
    fetchImpl,
  };
}
test("hidden keys and scoped OAuth coexist with custom and legacy servers", async (t) => {
  const { doc, secrets, logs, run, requests, fetchImpl } = fixture(t);
  const original = doc.toJS().mcp_servers;
  assert.equal(
    await run(
      "1",
      "sample-composio",
      "2",
      "sample-executor",
      "3",
      link,
      "callback",
      "s",
    ),
    "back",
  );
  const servers = doc.toJS().mcp_servers;
  assert.deepEqual(servers.slice(0, 2), original);
  assert.match(String(doc), /# preserve/);
  assert.equal(servers.length, 5);
  assert.equal(new Set(servers.map((s: { name: string }) => s.name)).size, 5);
  assert.equal(servers[2].url, "https://connect.composio.dev/mcp");
  assert.equal(
    secrets.get(servers[2].headers_env["x-consumer-api-key"]),
    "sample-composio",
  );
  assert.equal(servers[3].url, EXECUTOR_MCP_URL);
  assert.equal(secrets.get(servers[3].bearer_env), "sample-executor");
  assert.equal(servers[4].url, EXECUTOR_MCP_URL);
  const saved = JSON.parse(secrets.get(servers[4].bearer_env)!);
  assert.equal(saved.executorUrl, link);
  assert.equal(saved.access, "sample-access");
  assert.equal(saved.refresh, "sample-refresh");
  assert.equal(saved.pending, undefined);
  assert.doesNotMatch(
    String(doc) + logs.join(" "),
    /sample-|custom\.example|login\.example/,
  );
  assert.deepEqual(
    requests.map((r) => r.init.method + " " + r.url),
    [
      "GET https://custom.example/.well-known/oauth-protected-resource/mcp?connection=demo",
      "GET " + issuer + "/.well-known/oauth-authorization-server",
      "POST " + issuer + "/register",
      "POST " + issuer + "/token",
      "GET https://custom.example/mcp/whoami?connection=demo",
    ],
  );
  const form = new URLSearchParams(String(requests[3].init.body));
  assert.match(form.get("code_verifier")!, /^[\w-]{43}$/);
  form.delete("code_verifier");
  assert.deepEqual(Object.fromEntries(form), {
    grant_type: "authorization_code",
    code: "sample-code",
    redirect_uri: MCP_OAUTH_REDIRECT_URI,
    client_id: "sample-client",
    resource: link,
  });
  assert.equal(
    new Headers(requests[4].init.headers).get("authorization"),
    "Bearer sample-access",
  );
  await withDir("fio-mcp-setup-", async (dir) => {
    const yaml = stringify({
      bots: [
        {
          ...doc.toJS(),
          channel: { type: "console" },
          agent: { command: "fake" },
        },
      ],
    });
    saveSecrets(dir, secrets);
    secrets.clear();
    const env = { OLD_KEY: "legacy-test" };
    const config = parseConfig(yaml, { baseDir: dir, dataDir: dir, env });
    const runtime = await runtimeServers(
      config.bots[0].mcpServers,
      { mcpCapabilities: { http: true } },
      env,
      dir,
      { lookupHost: async () => [{ address: "93.184.216.34" }], fetchImpl },
    );
    assert.deepEqual(runtime[0], {
      name: "executor",
      command: "private-program",
      args: [],
      env: [],
    });
    const http = (
      index: number,
      url: string,
      value: string,
      name = "Authorization",
    ) => ({
      name: servers[index].name,
      type: "http",
      url,
      headers: [{ name, value }],
    });
    assert.deepEqual(runtime.slice(1), [
      http(1, "https://legacy.example/mcp", "Bearer legacy-test"),
      http(
        2,
        "https://connect.composio.dev/mcp",
        "sample-composio",
        "x-consumer-api-key",
      ),
      http(3, EXECUTOR_MCP_URL, "Bearer sample-executor"),
      http(4, link, "Bearer sample-access"),
    ]);
    assert.deepEqual(env, { OLD_KEY: "legacy-test" });
    assert.equal(requests.length, 5);
  });
});
test("back discards edits and Enter keeps existing credentials", async (t) => {
  const { doc, secrets, run } = fixture(t);
  const before = String(doc);
  await run("1", "draft-key", "b");
  assert.equal(String(doc), before);
  assert.equal(secrets.size, 0);
  assert.equal(await run("2", "executor-key", "s"), "back");
  assert.notEqual(String(doc), before);
  const after = String(doc);
  await run("2", "", "s");
  assert.equal(String(doc), after);
});

test("hidden credential prompt does not treat remove as a delete magic word", async (t) => {
  const { doc, secrets, prompts, run } = fixture(t);
  await run("2", "executor-key", "3", link, "callback", "s");
  assert.equal(doc.toJS().mcp_servers.length, 4);
  assert.equal(secrets.size, 2);
  prompts.length = 0;

  await run("2", "remove", "3", "remove", "s");
  assert.equal(doc.toJS().mcp_servers.length, 4);
  assert.equal(secrets.size, 2);
  assert.ok(
    prompts.includes("Executor API key (hidden, Enter to keep): "),
    prompts.join("\n"),
  );
  assert.doesNotMatch(prompts.join("\n"), /remove to delete/i);
});
test("invalid link and unverified callback never stage credentials", async (t) => {
  const { doc, secrets, run, requests } = fixture(t);
  const before = String(doc);
  await run(
    "3",
    "https://bad.example/mcp?token=sample",
    "3",
    link,
    "wrong",
    "s",
  );
  assert.equal(requests.length, 3);
  assert.equal(String(doc), before);
  assert.equal(secrets.size, 0);
});

test("API keys reject spaces, control characters and non-ASCII header values", async (t) => {
  const { doc, secrets, logs, run } = fixture(t);
  const before = String(doc);
  await run(
    "1",
    "sample key",
    "2",
    "sample\tkey",
    "1",
    "sampleé",
    "2",
    "sample\x7f",
    "s",
  );
  assert.equal(secrets.size, 0);
  assert.equal(String(doc), before);
  assert.doesNotMatch(logs.join(" "), /sample/);
});

test("lists configured MCP servers directly without leaking secrets or URLs", async (t) => {
  const emptyDoc = parseDocument("name: empty\n");
  const emptyLogs: string[] = [];
  t.mock.method(console, "log", (line: string) => emptyLogs.push(line));
  await mcpMenu(
    {
      ask: async () => "b",
      read: async () => {
        throw new Error("unexpected read");
      },
    },
    emptyDoc.contents as YAMLMap,
    new Map(),
  );
  assert.match(emptyLogs.join("\n"), /No MCP servers configured\./);
  assert.doesNotMatch(emptyLogs.join("\n"), /r - Remove/);

  const { logs, run } = fixture(t);
  await run("1", "sample-composio", "2", "sample-executor", "b");
  const output = logs.join("\n");
  assert.match(
    output,
    /Configured\n  • executor \(custom\)\n  • legacy \(custom\)/,
  );
  assert.match(
    output,
    /Configured\n  • executor \(custom\)\n  • legacy \(custom\)\n  • composio \(Composio API key\)\n  • executor-2 \(Executor API key\)/,
  );
  assert.doesNotMatch(output, /\(configured\)/);
  assert.doesNotMatch(
    output,
    /sample-|private-program|legacy\.example|OLD_KEY/,
  );
});

test("explicit remove lists all configured servers and requires confirmation", async (t) => {
  const emptyDoc = parseDocument("name: empty\n");
  const emptyLogs: string[] = [];
  t.mock.method(console, "log", (line: string) => emptyLogs.push(line));
  const emptyAnswers = ["r", "x", "b"];
  await mcpMenu(
    {
      ask: async () => emptyAnswers.shift()!,
      read: async () => {
        throw new Error("unexpected read");
      },
    },
    emptyDoc.contents as YAMLMap,
    new Map(),
  );
  assert.doesNotMatch(emptyLogs.join("\n"), /r - Remove MCP server/);
  assert.match(emptyLogs.join("\n"), /No MCP servers to remove\./);
  assert.match(emptyLogs.join("\n"), /Choose 1, 2, 3, b or s\./);

  const { doc, secrets, logs, prompts, fallbacks, run } = fixture(t);
  const before = String(doc);

  // Even with only custom and legacy servers, r is offered and lists both.
  await run("x", "r", "b", "b");
  assert.match(logs.join("\n"), /r - Remove MCP server/);
  assert.match(logs.join("\n"), /Choose 1, 2, 3, r, b or s\./);
  assert.match(
    logs.join("\n"),
    /Remove MCP server\n1 - executor \(custom\)\n2 - legacy \(custom\)\nb - Back/,
  );
  assert.equal(String(doc), before);

  await run("1", "sample-composio", "2", "sample-executor", "s");
  const afterTwo = String(doc);
  assert.equal(secrets.size, 2);

  logs.length = 0;
  prompts.length = 0;
  fallbacks.length = 0;
  await run(
    "r",
    "b",
    "r",
    "",
    "r",
    "9",
    "r",
    "1",
    "",
    "r",
    "2",
    "n",
    "r",
    "3",
    "no",
    "b",
  );
  const cancelOut = logs.join("\n");
  assert.match(
    cancelOut,
    /r - Remove MCP server\nb - Back without saving\ns - Save and back$/m,
  );
  assert.doesNotMatch(cancelOut, /^q - /m);
  assert.match(
    cancelOut,
    /Remove MCP server\n1 - executor \(custom\)\n2 - legacy \(custom\)\n3 - composio \(Composio API key\)\n4 - executor-2 \(Executor API key\)\nb - Back/,
  );
  assert.equal(cancelOut.match(/Removal cancelled\./g)?.length, 3);
  for (const label of [
    "executor (custom)",
    "legacy (custom)",
    "composio (Composio API key)",
  ]) {
    const confirmIndex = prompts.indexOf(`Remove ${label}? (y/n)`);
    assert.ok(confirmIndex >= 0, prompts.join("\n"));
    assert.equal(fallbacks[confirmIndex], "n");
  }
  assert.equal(String(doc), afterTwo);
  assert.equal(secrets.size, 2);
  assert.doesNotMatch(
    cancelOut,
    /sample-|private-program|legacy\.example|OLD_KEY/,
  );

  // Confirming removal of custom, legacy or managed servers in draft is discarded on b.
  await run("r", "1", "y", "r", "1", "y", "r", "2", "y", "b");
  assert.equal(String(doc), afterTwo);
  assert.equal(secrets.size, 2);

  // Confirming with yes + s removes only the selected managed server.
  await run("r", "4", "yes", "s");
  assert.deepEqual(
    doc.toJS().mcp_servers.map((s: { name: string }) => s.name),
    ["executor", "legacy", "composio"],
  );
  assert.match(String(doc), /# preserve/);
  assert.equal(secrets.size, 1);

  // Confirming removal of the legacy HTTP server preserves custom and managed entries.
  await run("r", "2", "Y", "s");
  assert.deepEqual(
    doc.toJS().mcp_servers.map((s: { name: string }) => s.name),
    ["executor", "composio"],
  );
  assert.match(String(doc), /# preserve/);
  assert.equal(secrets.size, 1);

  // Confirming removal of the custom stdio server preserves the remaining managed entry and secret.
  await run("r", "1", "y", "s");
  assert.deepEqual(
    doc.toJS().mcp_servers.map((s: { name: string }) => s.name),
    ["composio"],
  );
  assert.equal(secrets.size, 1);

  // Confirming removal of the last server leaves an empty list and clears staged secrets.
  await run("r", "1", "y", "s");
  assert.deepEqual(doc.toJS().mcp_servers, []);
  assert.equal(secrets.size, 0);
  logs.length = 0;
  await run("b");
  assert.match(logs.join("\n"), /No MCP servers configured\./);
  assert.doesNotMatch(logs.join("\n"), /r - Remove MCP server/);
});

test("removing custom, legacy and saved managed servers never deletes external files or leaks secrets", async (t) =>
  withDir("fio-mcp-remove-", async (dir) => {
    const script = join(dir, "custom-mcp.sh");
    writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const savedRef = newRef("composio", "demo");
    saveSecrets(dir, new Map([[savedRef, "persisted-secret"]]));
    const credFile = join(dir, "credentials", savedRef);
    const doc = parseDocument(
      stringify({
        name: "demo",
        mcp_servers: [
          { name: "local-tool", command: script },
          {
            name: "legacy-http",
            type: "http",
            url: "https://legacy.example/mcp",
            bearer_env: "LEGACY_TOKEN",
          },
          {
            name: "composio",
            type: "http",
            url: "https://connect.composio.dev/mcp",
            headers_env: { "x-consumer-api-key": savedRef },
          },
        ],
      }),
    );
    const logs: string[] = [];
    t.mock.method(console, "log", (line: string) => logs.push(line));
    const answers = ["r", "1", "y", "r", "1", "y", "r", "1", "y", "s"];
    await mcpMenu(
      {
        ask: async () => answers.shift()!,
        read: async () => {
          throw new Error("unexpected read");
        },
      },
      doc.contents as YAMLMap,
      new Map(),
    );
    assert.deepEqual(answers, []);
    assert.deepEqual(doc.toJS().mcp_servers, []);
    assert.equal(existsSync(script), true);
    assert.equal(readFileSync(script, "utf8"), "#!/bin/sh\nexit 0\n");
    assert.equal(existsSync(credFile), true);
    assert.equal(readFileSync(credFile, "utf8"), "persisted-secret");
    assert.doesNotMatch(
      logs.join("\n"),
      /persisted-secret|custom-mcp\.sh|legacy\.example|LEGACY_TOKEN|FIO_SAVED_/,
    );
    const config = parseConfig(
      stringify({
        bots: [
          {
            ...doc.toJS(),
            channel: { type: "console" },
            agent: { command: "fake" },
          },
        ],
      }),
      { baseDir: dir, dataDir: dir, env: {} },
    );
    assert.deepEqual(config.bots[0].mcpServers, []);
  }));

test("initial Executor OAuth URL prompt is visible without hidden label while keys and callback stay hidden", async (t) => {
  const { reads, run } = fixture(t);
  await run(
    "1",
    "sample-composio",
    "2",
    "sample-executor",
    "3",
    link,
    "callback",
    "3",
    "",
    "s",
  );
  assert.deepEqual(
    reads.map((r) => r.hidden),
    [true, true, false, true, false],
  );
  for (const { prompt, hidden } of reads)
    assert.equal(prompt.includes("hidden"), hidden);
  assert.equal(
    reads[2].prompt,
    "Executor custom connection link + OAuth PKCE: ",
  );
  assert.equal(
    reads[4].prompt,
    "Executor custom connection link + OAuth PKCE (Enter to keep): ",
  );
});
