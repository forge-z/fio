import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withDir } from "./helpers.js";
import { agentEnv, parseConfig } from "../src/config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { answer, startHttpMcp } from "./fixtures/mcp-fakes.js";
import { runtimeServers } from "../src/agents/mcp.js";
import { checkMcpServers, mcpTransport } from "../src/agents/mcp-health.js";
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
function fixture(t: TestContext, respond?: (url: string) => Response) {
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
    if (respond) return respond(String(url));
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
          if (prompt.startsWith("Executor custom connection")) {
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
            (respond
              ? url.searchParams.get("redirect_uri")
              : MCP_OAUTH_REDIRECT_URI) +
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
      "4",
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
  await run("2", "executor-key", "4", link, "callback", "s");
  assert.equal(doc.toJS().mcp_servers.length, 4);
  assert.equal(secrets.size, 2);
  prompts.length = 0;

  await run("2", "remove", "4", "remove", "s");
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
    "4",
    "https://bad.example/mcp?token=sample",
    "4",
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
  assert.match(emptyLogs.join("\n"), /Choose 1, 2, 3, 4, 5, b or s\./);

  const { doc, secrets, logs, prompts, fallbacks, run } = fixture(t);
  const before = String(doc);

  // Even with only custom and legacy servers, r is offered and lists both.
  await run("x", "r", "b", "b");
  assert.match(logs.join("\n"), /r - Remove MCP server/);
  assert.match(logs.join("\n"), /Choose 1, 2, 3, 4, 5, r, b or s\./);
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
    "4",
    link,
    "callback",
    "4",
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

const endpoint = "https://tools.example:8443/path/mcp";
const custom = ["5", "docs", endpoint];
const token = "synthetic-private-key";
const caps = { mcpCapabilities: { http: true } };

test("Custom URL offers explicit authentication choices and cancels empty keys", async (t) => {
  const { doc, run, secrets, logs } = fixture(t);
  await run(...custom, "1", "s");
  assert.equal(doc.toJS().mcp_servers[2].bearer_env, undefined);
  assert.match(
    logs.join("\n"),
    /1 - No authentication\n2 - API key or Bearer token/,
  );
  await run(...custom, "2", token, "s");
  const saved = String(doc);
  for (const answers of [["b"], ["2", ""], ["2", "b"], ["invalid"]]) {
    await run(...custom, ...answers, "s");
    assert.equal(String(doc), saved);
  }
  await run(...custom, "1", "s");
  assert.equal(secrets.size, 0);
  assert.equal(doc.toJS().mcp_servers[2].bearer_env, undefined);
});

const loginResource = "https://tools.example/path/mcp";
const loginEntry = ["5", "docs", loginResource];
function loginFixture(
  t: TestContext,
  registration = true,
  changeIssuer = false,
) {
  let current = issuer;
  let discoveries = 0;
  return fixture(t, (url) => {
    if (url === loginResource)
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer resource_metadata="https://tools.example/meta"',
        },
      });
    if (url === "https://tools.example/meta") {
      if (changeIssuer && discoveries++ > 0) current = issuer + "/";
      return Response.json({
        resource: loginResource,
        authorization_servers: [current],
      });
    }
    if (url === issuer + "/.well-known/oauth-authorization-server")
      return Response.json({
        ...mockResponses[1],
        issuer: current,
        authorization_response_iss_parameter_supported: changeIssuer,
        registration_endpoint: registration ? issuer + "/register" : undefined,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (url === issuer + "/register") return Response.json(mockResponses[2]);
    assert.equal(url, issuer + "/token");
    return Response.json({ ...mockResponses[3], token_type: "Bearer" });
  });
}

test("Custom URL OAuth cancels before exchange and leaves the existing key intact", async (t) => {
  const { doc, run, secrets, reads, requests } = loginFixture(t);
  await run(...loginEntry, "2", token, "s");
  const saved = String(doc);
  const old = new Map(secrets);
  await run(...loginEntry, "3", "b", "s");
  assert.ok(
    reads.some(
      (r) => r.hidden && r.prompt.includes("Paste the final browser URL"),
    ),
  );
  assert.ok(!requests.some((r) => r.url === issuer + "/token"));
  assert.equal(String(doc), saved);
  assert.deepEqual(secrets, old);
});

test("Custom URL OAuth asks privately for a public client ID only when required", async (t) => {
  const { doc, run, secrets, reads, requests, logs } = loginFixture(t, false);
  const saved = String(doc);
  await run(...loginEntry, "3", "", "s");
  assert.ok(
    reads.some((r) => r.hidden && r.prompt.includes("Public client ID")),
  );
  assert.equal(String(doc), saved);
  assert.equal(secrets.size, 0);
  await run(...loginEntry, "3", "my-public-client", "b", "s");
  assert.ok(
    reads.some(
      (r) => r.hidden && r.prompt.includes("client_id=my-public-client"),
    ),
  );
  assert.ok(!requests.some((r) => r.url === issuer + "/register"));
  assert.equal(String(doc), saved);
  assert.doesNotMatch(logs.join(" "), /my-public-client/);
});

test("manual client registration rejects a different issuer sharing the same redirect URI", async (t) => {
  const { run, reads, requests, secrets } = loginFixture(t, false, true);
  await run(...loginEntry, "3", "my-public-client", "invalid", "s");
  assert.equal(requests.length, 6);
  assert.ok(reads.some((r) => r.prompt.includes("Public client ID")));
  assert.ok(!reads.some((r) => r.prompt.includes("my-public-client")));
  assert.equal(secrets.size, 0);
});

test("Custom URL OAuth saves a private login, keeps it on cancellation and supports replacement", async (t) => {
  const { doc, run, secrets, logs, reads, requests } = loginFixture(t);
  await run(...loginEntry, "3", "callback", "s");
  const saved = String(doc);
  assert.equal(doc.toJS().mcp_servers.length, 3);
  const ref = doc.toJS().mcp_servers[2].bearer_env;
  assert.match(ref, /^FIO_SAVED_LOGIN_/);
  assert.match(secrets.get(ref)!, /sample-access/);
  assert.ok(
    reads.some(
      (r) => r.hidden && r.prompt.includes("Paste the final browser URL"),
    ),
  );
  assert.match(logs.join("\n"), /3 - Sign in with OAuth/);
  const old = new Map(secrets);
  for (const answers of [
    ["", "s"],
    ["3", "b", "s"],
    ["3", "bad-callback", "s"],
    ["3", "callback", "b"],
    ["2", token, "b"],
  ]) {
    await run(...loginEntry, ...answers);
    assert.equal(String(doc), saved);
    assert.deepEqual(secrets, old);
  }
  assert.equal(requests.filter((r) => r.url === issuer + "/token").length, 2);
  await run(...loginEntry, "3", "callback", "s");
  assert.equal(secrets.has(ref), false);
  assert.equal(secrets.size, 1);
  await run(...loginEntry, "2", token, "s");
  assert.equal(secrets.size, 1);
  assert.match(doc.toJS().mcp_servers[2].bearer_env, /^FIO_SAVED_CUSTOM_/);
  assert.doesNotMatch(
    saved + logs.join(" "),
    /sample-access|sample-refresh|sample-code|bad-callback|login\.example/,
  );
});

test("Custom URL discards replacement and confirmed removal of a saved token", async (t) => {
  const { doc, run, secrets } = fixture(t);
  await run(...custom, "2", token, "s");
  const saved = String(doc);
  const credentials = new Map(secrets);
  for (const edit of [
    [...custom, "2", "replacement"],
    ["r", "3", "y"],
  ]) {
    await run(...edit, "b");
    assert.equal(String(doc), saved);
    assert.deepEqual(secrets, credentials);
  }
});

for (const [provider, choice, input] of [
  ["Composio", "1", ["new-composio"]],
  ["Executor", "2", ["new-executor"]],
  ["Executor OAuth", "4", [link, "callback"]],
] as const) {
  test(`${provider} refreshes credentials when a legacy server shares its URL`, async (t) => {
    const { doc, run, secrets, requests } = fixture(t);
    await run(choice, ...(choice === "4" ? input : ["old-key"]), "s");
    const [oldRef] = secrets.keys();
    const preset = doc.toJS().mcp_servers[2];
    doc.setIn(["mcp_servers", 1, "url"], preset.url);
    const legacy = doc.toJS().mcp_servers[1];
    requests.length = 0;

    await run(choice, ...input, "s");
    const servers = doc.toJS().mcp_servers;
    assert.equal(servers.length, 3);
    assert.deepEqual(servers[1], legacy);
    assert.equal(secrets.has(oldRef), false);
    const ref =
      servers[2].bearer_env ?? servers[2].headers_env["x-consumer-api-key"];
    if (choice === "4")
      assert.equal(JSON.parse(secrets.get(ref)!).executorUrl, link);
    else assert.equal(secrets.get(ref), input[0]);
  });
}

test("Custom URL saves multiple servers alongside Executor OAuth and edits by name", async (t) => {
  const { doc, run, secrets, logs, reads } = fixture(t);
  const original = doc.toJS().mcp_servers;
  const publicServer = ["5", "public", endpoint + "2", "1"];
  await run("4", link, "callback", ...custom, "2", token, ...publicServer, "s");
  assert.match(logs.join("\n"), /5 - Custom URL/);
  const saved = doc.toJS().mcp_servers;
  assert.deepEqual(saved.slice(0, 2), original);
  assert.equal(saved[2].url, EXECUTOR_MCP_URL);
  assert.equal(JSON.parse(secrets.get(saved[2].bearer_env)!).executorUrl, link);
  assert.ok(secrets.has(saved[3].bearer_env));
  assert.deepEqual(saved[4], {
    name: "public",
    type: "http",
    url: endpoint + "2",
  });
  assert.equal(secrets.size, 2);
  assert.equal(
    reads.filter((r) => r.hidden && /Bearer/.test(r.prompt)).length,
    1,
  );
  await run(...custom, "", "s");
  assert.deepEqual(doc.toJS().mcp_servers, saved);
  await run(...custom, "2", "replacement-token", "s");
  assert.notEqual(doc.toJS().mcp_servers[3].bearer_env, saved[3].bearer_env);
  assert.equal(secrets.has(saved[3].bearer_env), false);
  await run("5", "docs", endpoint + "/new", "1", "s");
  assert.deepEqual(doc.toJS().mcp_servers[3], {
    name: "docs",
    type: "http",
    url: endpoint + "/new",
  });
  assert.equal(secrets.size, 1);
  await run(...custom, "2", token, "r", "4", "yes", "s");
  assert.deepEqual(doc.toJS().mcp_servers, [...saved.slice(0, 3), saved[4]]);
  assert.equal(secrets.size, 1);
  assert.doesNotMatch(
    String(doc) + logs.join(" "),
    /synthetic-private|replacement-token|sample-access/,
  );
  assert.doesNotMatch(logs.join(" "), /tools\.example|FIO_SAVED/);
});

test("Custom URL rejects invalid input, protects legacy rows and discards cancelled edits", async (t) => {
  const { doc, run, secrets, logs } = fixture(t);
  const before = String(doc);
  for (const name of [
    "b",
    "",
    "two words",
    "café",
    "fio-memory",
    "x".repeat(65),
    "legacy",
    "executor",
  ])
    await run("5", name, "s");
  for (const url of [
    "b",
    "",
    "http://example.org",
    "https://user:pass@example.org",
    endpoint + "?token=private",
    endpoint + "#private",
    endpoint + "/sk-123456789",
    "https://legacy.example/mcp",
  ])
    await run("5", "docs", url, "s");
  for (const key of [
    "b",
    "invalid private",
    "private\tkey",
    "privateé",
    "x".repeat(131073),
  ])
    await run(...custom, "2", key, "s");
  await run(...custom, "2", token, "b");
  assert.equal(String(doc), before);
  assert.equal(secrets.size, 0);
  assert.doesNotMatch(logs.join(" "), /private|user:pass|sk-123456789/);
});

test("Custom URL prevents duplicate endpoints in either order with presets", async (t) => {
  const { doc, run, secrets, requests } = fixture(t);
  for (const [choice, url, credentials] of [
    ["1", "https://connect.composio.dev/mcp", [token]],
    ["2", EXECUTOR_MCP_URL, [token]],
    ["4", EXECUTOR_MCP_URL, [link, "callback"]],
  ] as const) {
    const add = ["5", "docs", url.replace(/\/mcp$/, ":443/mcp")];
    await run(...add, "2", token, choice, "s");
    assert.equal(requests.length, 0);
    assert.equal(doc.toJS().mcp_servers.length, 3);
    assert.equal(doc.toJS().mcp_servers[2].name, "docs");
    await run("r", "3", "y", choice, ...credentials, ...add, "s");
    assert.equal(doc.toJS().mcp_servers.length, 3);
    assert.notEqual(doc.toJS().mcp_servers[2].name, "docs");
    await run("r", "3", "y", "s");
    assert.equal(secrets.size, 0);
  }
  const alias = endpoint.replace("tools", "TOOLS");
  await run(...custom, "1", "5", "alias", alias, "s");
  assert.equal(doc.toJS().mcp_servers.length, 3);
  await run("5", "docs", "https://legacy.example/mcp", "s");
  assert.equal(doc.toJS().mcp_servers[2].url, endpoint);
});

async function savedCustom(t: TestContext, dir: string) {
  const { doc, secrets, run } = fixture(t);
  await run(...custom, "2", token, "s");
  const row = {
    name: "demo",
    channel: { type: "console" },
    agent: { command: "fake" },
    mcp_servers: doc.toJS().mcp_servers.slice(2),
  };
  const parse = () =>
    parseConfig(stringify({ bots: [row] }), {
      baseDir: dir,
      dataDir: dir,
      env: { LANG: token },
    });
  saveSecrets(dir, secrets);
  secrets.clear();
  const config = parse();
  const [server] = config.bots[0].mcpServers;
  assert.equal(server?.type, "http");
  return { config, row, parse, server };
}

test("Custom URL binds the saved Bearer to one bot, exact URL and header at config and runtime", async (t) =>
  withDir("fio-custom-", async (dir) => {
    const { config, row, parse, server } = await savedCustom(t, dir);
    assert.deepEqual(
      agentEnv(config.bots[0], config.bots, { LANG: token }),
      {},
    );
    const run = () => runtimeServers([server], caps, {}, dir);
    const env = { [server.bearerEnv!]: token };
    await assert.rejects(
      runtimeServers([server], caps, env, join(dir, "missing")),
      /MCP credential unavailable/,
    );
    assert.deepEqual(await run(), [
      {
        name: "docs",
        type: "http",
        url: endpoint,
        headers: [{ name: "Authorization", value: "Bearer " + token }],
      },
    ]);
    row.name = "sibling";
    assert.throws(parse, /MCP credential/);
    row.name = "demo";
    for (const url of [
      endpoint + "/other",
      endpoint.replace("8443", "8444"),
      endpoint.replace("tools", "other"),
    ]) {
      row.mcp_servers[0].url = server.url = url;
      assert.throws(parse, /MCP credential/);
      await assert.rejects(run, /MCP credential/);
    }
    server.url = row.mcp_servers[0].url = endpoint;
    server.headersEnv = row.mcp_servers[0].headers_env = {
      "X-Key": server.bearerEnv!,
    };
    assert.throws(parse, /MCP credential/);
    await assert.rejects(run, /MCP credential/);
  }));

test("Custom URL health checks never resend a Bearer to a redirected path", async (t) =>
  withDir("fio-custom-", async (dir) => {
    const { server } = await savedCustom(t, dir);
    const requests: Array<[string, string | null]> = [];
    const result = await checkMcpServers([server], {
      dataDir: dir,
      env: {},
      fetch: async (url, init) => {
        requests.push([
          String(url),
          new Headers(init?.headers).get("authorization"),
        ]);
        return requests.length === 1
          ? Response.redirect(endpoint + "/redirect", 307)
          : new Response(token, { status: 403 });
      },
    });
    assert.deepEqual(requests, [[endpoint, "Bearer " + token]]);
    assert.doesNotMatch(
      JSON.stringify(result),
      /synthetic-private|tools\.example/,
    );
  }));

test("Custom URL transport never replays redirected tool calls", async (t) =>
  withDir("fio-custom-", async (dir) => {
    const { server } = await savedCustom(t, dir);
    const [spec] = await runtimeServers([server], caps, {}, dir);
    const client = new Client({ name: "fixture", version: "1" });
    t.after(() => client.close());
    const calls: string[] = [];
    let target: string;
    await client.connect(
      mcpTransport(server, spec, {
        fetch: async (url, init) => {
          if (init?.method !== "POST")
            return new Response(null, { status: 405 });
          const message = JSON.parse(String(init.body));
          if (message.method === "tools/call") {
            calls.push(String(url));
            assert.equal(init.redirect, "error");
            assert.equal(
              new Headers(init.headers).get("authorization"),
              "Bearer " + token,
            );
            return Response.redirect(target, 307);
          }
          const result = answer(message);
          return result
            ? Response.json(result)
            : new Response(null, { status: 202 });
        },
      }),
    );
    const { tools } = await client.listTools();
    for (target of [endpoint + "/redirect", endpoint]) {
      calls.length = 0;
      await assert.rejects(
        client.callTool({ name: tools[0].name, arguments: {} }),
        /MCP redirect refused/,
      );
      assert.deepEqual(calls, [endpoint]);
    }
  }));

test("Custom URL lists and calls a tool over real loopback with the saved Bearer", async (t) =>
  withDir("fio-custom-", async (dir) => {
    const { server } = await savedCustom(t, dir);
    const [spec] = await runtimeServers([server], caps, {}, dir);
    assert.ok("type" in spec && spec.type === "http");
    const local = await startHttpMcp("call");
    const client = new Client({ name: "fixture", version: "1" });
    try {
      await client.connect(
        mcpTransport(server, spec, {
          fetch: (url, init) => {
            assert.equal(String(url), endpoint);
            return fetch(local.url, init);
          },
        }),
      );
      const { tools } = await client.listTools();
      assert.equal(tools[0].name, "lookup");
      const result = await client.callTool({
        name: tools[0].name,
        arguments: {},
      });
      assert.deepEqual(result.content, [
        { type: "text", text: "synthetic result" },
      ]);
      assert.ok(
        local.methods.includes("tools/list") &&
          local.methods.includes("tools/call"),
      );
      assert.ok(
        local.headers.every((h) => h.authorization === "Bearer " + token),
      );
    } finally {
      await client.close();
      await local.close();
    }
  }));

test("Custom URL preserves distinct paths with a trailing slash", async (t) => {
  const { doc, run } = fixture(t);
  await run(...custom, "1", "5", "other", endpoint + "/", "1", "s");
  assert.equal(doc.toJS().mcp_servers[3]?.url, endpoint + "/");
});
