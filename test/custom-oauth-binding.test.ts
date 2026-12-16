import { test } from "node:test";
import assert from "node:assert/strict";
import { stringify } from "yaml";
import { parseConfig, agentEnv } from "../src/config.js";
import { runtimeServers } from "../src/agents/mcp.js";
import { checkMcpServers } from "../src/agents/mcp-health.js";
import { newRef, readSecret, saveSecrets } from "../src/secrets.js";
import * as oauth from "../src/mcp-oauth.js";
import { withDir } from "./helpers.js";

const resource = "https://tools.example/docs";
const issuer = "https://login.example/team";
const credential = {
  type: "custom-oauth" as const,
  bot: "Desk",
  name: "docs",
  resource,
  issuer,
  tokenEndpoint: issuer + "/token",
  clientId: "public",
  grantBinding: "synthetic-binding",
  access: "synthetic-access",
  refresh: "synthetic-refresh",
  expires: 100,
};
const lookupHost = async () => [{ address: "93.184.216.34" }];
const caps = { mcpCapabilities: { http: true } };
test("Custom OAuth binds exact bot, server and URL at save and dispatch and rotates only at its issuer", () =>
  withDir("fio-binding-", async (dir) => {
    const ref = newRef("login", "Desk");
    saveSecrets(dir, new Map([[ref, JSON.stringify(credential)]]));
    const server = {
      type: "http" as const,
      name: "docs",
      url: resource,
      bearerEnv: ref,
      headersEnv: {},
    };
    const parse = (bot = "Desk", name = "docs", url = resource) =>
      parseConfig(
        stringify({
          bots: [
            {
              name: bot,
              channel: { type: "console" },
              agent: { command: "fake" },
              mcp_servers: [{ name, type: "http", url, bearer_env: ref }],
            },
          ],
        }),
        { env: { LANG: credential.refresh }, baseDir: dir, dataDir: dir },
      );
    const config = parse();
    assert.deepEqual(
      agentEnv(config.bots[0], config.bots, { LANG: credential.refresh }),
      {},
    );
    const requests: string[] = [];
    const options = {
      now: 200,
      lookupHost,
      botName: "Desk",
      fetchImpl: async (url: unknown, init?: RequestInit) => {
        requests.push(String(url));
        assert.equal(init?.redirect, "error");
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("resource"), resource);
        assert.equal(form.get("refresh_token"), credential.refresh);
        return Response.json({
          access_token: "fresh",
          refresh_token: "rotated",
          expires_in: 3600,
          token_type: "Bearer",
        });
      },
    };
    for (const [botName, name, url] of [
      ["desk", "docs", resource],
      ["Desk", "Docs", resource],
      ["Desk", "docs", resource + "/"],
    ]) {
      assert.throws(() => parse(botName, name, url), /MCP credential/);
      await assert.rejects(
        runtimeServers([{ ...server, name, url }], caps, {}, dir, {
          ...options,
          botName,
        }),
        /MCP credential/,
      );
    }
    assert.deepEqual(requests, []);
    const load = () => runtimeServers([server], caps, {}, dir, options);
    const results = await Promise.all([load(), load()]);
    assert.deepEqual(requests, [credential.tokenEndpoint]);
    assert.equal(JSON.parse(readSecret(dir, ref)!).refresh, "rotated");
    for (const result of results)
      assert.deepEqual(result, [
        {
          type: "http",
          name: "docs",
          url: resource,
          headers: [{ name: "Authorization", value: "Bearer fresh" }],
        },
      ]);
    const sent: string[] = [];
    await checkMcpServers([server], {
      dataDir: dir,
      env: {},
      oauth: options,
      botName: "Desk",
      fetch: async (url, init) => {
        sent.push(String(url));
        assert.equal(init?.redirect, "error");
        return Response.redirect(resource + "/other", 307);
      },
    });
    assert.deepEqual(sent, [resource]);
  }));
test("Tampered refresh metadata never receives the grant or falls back to env", () =>
  withDir("fio-bind-", async (dir) => {
    const requests: string[] = [];
    for (const tokenEndpoint of [
      "https://other.example/token",
      "http://login.example/token",
      "https://guest@login.example/token",
      issuer + "/token#fragment",
    ]) {
      const ref = newRef("login", "Desk");
      saveSecrets(
        dir,
        new Map([[ref, JSON.stringify({ ...credential, tokenEndpoint })]]),
      );
      await assert.rejects(
        runtimeServers(
          [
            {
              type: "http",
              name: "docs",
              url: resource,
              bearerEnv: ref,
              headersEnv: {},
            },
          ],
          caps,
          { [ref]: "fallback" },
          dir,
          {
            lookupHost,
            botName: "Desk",
            fetchImpl: async (url) => {
              requests.push(String(url));
              return new Response();
            },
          },
        ),
        /MCP credential/,
      );
    }
    assert.deepEqual(requests, []);
  }));

const executorUrl = "https://tools.example/mcp?connection=test";
const executorGrant: oauth.McpOauthCredential = {
  type: "oauth",
  resource: executorUrl,
  executorUrl,
  issuer,
  tokenEndpoint: "https://tokens.example/token",
  clientId: "public",
  grantBinding: "executor-only",
  connectionId: "test",
  mode: "native",
  organizationId: "org",
  refresh: "private-refresh",
  expires: 0,
};
const whoami = "https://tools.example/mcp/whoami?connection=test";
function executorFixture(...discovery: unknown[]) {
  const calls: string[] = [];
  const replies = [
    ...discovery,
    { access_token: "fresh", refresh_token: "rotated", expires_in: 3600 },
    {
      access: { kind: "connection", id: "test" },
      organization: { id: "org" },
      mode: "native",
    },
  ];
  const options = {
    resource: executorUrl,
    lookupHost,
    fetchImpl: async (url: unknown) => {
      calls.push(String(url));
      return Response.json(replies.shift());
    },
  };
  return { options, calls };
}

test("Executor uses separate public HTTPS endpoints advertised by the issuer", async () => {
  const { options, calls } = executorFixture(
    { resource: executorUrl, authorization_servers: [issuer] },
    {
      issuer,
      authorization_endpoint: "https://signin.example/authorize?scope=default",
      token_endpoint: executorGrant.tokenEndpoint,
      registration_endpoint: "https://clients.example/register",
    },
    { client_id: "public" },
  );
  const { credential, url } = await oauth.beginMcpOauthLogin(options);
  const authorize = new URL(url);
  assert.equal(authorize.origin, "https://signin.example");
  assert.equal(authorize.searchParams.get("scope"), "mcp offline_access");
  const callback =
    oauth.MCP_OAUTH_REDIRECT_URI +
    "?code=test&state=" +
    authorize.searchParams.get("state");
  const grant = await oauth.completeOauthPaste(credential, callback, options);
  assert.ok(oauth.verifiedExecutorOauth(grant, executorUrl));
  assert.deepEqual(calls.slice(2), [
    "https://clients.example/register",
    executorGrant.tokenEndpoint,
    whoami,
  ]);
});

test("existing Executor accounts refresh at their saved HTTPS token endpoint and recheck whoami", async () => {
  const { options, calls } = executorFixture();
  let saved = executorGrant;
  assert.ok(oauth.verifiedExecutorOauth(saved, executorUrl));
  const access = await oauth.ensureMcpOauthAccess({
    ...options,
    read: () => saved,
    write: (next) => {
      saved = next;
    },
  });
  assert.equal(access, "fresh");
  assert.equal(saved.refresh, "rotated");
  assert.deepEqual(calls, [executorGrant.tokenEndpoint, whoami]);
});

test("Executor callbacks retain URL parsing of unrelated parameters and invalid state errors", async () => {
  const { options } = executorFixture();
  const pending: oauth.McpOauthCredential = {
    type: "oauth",
    executorUrl,
    resource: executorUrl,
    clientId: "public",
    issuer,
    tokenEndpoint: issuer + "/token",
    pending: { state: "saved", verifier: "verifier", createdAt: Date.now() },
  };
  const callback = oauth.MCP_OAUTH_REDIRECT_URI + "?code=test&state=";
  await assert.rejects(
    oauth.completeOauthPaste(
      pending,
      callback.replace("test", "x".repeat(513)) + "saved",
      options,
    ),
    { category: "invalid" },
  );
  const grant = await oauth.completeOauthPaste(
    pending,
    callback + "saved&extra=two words",
    options,
  );
  assert.equal(grant.access, "fresh");
  await assert.rejects(
    oauth.completeOauthPaste(pending, callback + "wrong", options),
    { category: "invalid" },
  );
});

test("Executor health keeps the SDK same-origin redirect policy", () =>
  withDir("fio-executor-health-", async (dir) => {
    const ref = newRef("oauth", "Desk");
    saveSecrets(
      dir,
      new Map([
        [
          ref,
          JSON.stringify({
            ...executorGrant,
            tokenEndpoint: issuer + "/token",
            access: "valid",
            expires: Date.now() + 3600_000,
          }),
        ],
      ]),
    );
    const calls: string[] = [];
    const target = "https://tools.example/health";
    await checkMcpServers(
      [
        {
          type: "http",
          name: "executor",
          url: oauth.EXECUTOR_MCP_URL,
          bearerEnv: ref,
          headersEnv: {},
        },
      ],
      {
        dataDir: dir,
        env: {},
        oauth: { lookupHost },
        fetch: async (url) => {
          calls.push(String(url));
          return calls.length === 1
            ? Response.redirect(target, 307)
            : new Response(null, { status: 403 });
        },
      },
    );
    assert.deepEqual(calls, [executorUrl, target]);
  }));

test("A failed rotation never follows a redirect, logs the response or resends a spent grant", () =>
  withDir("fio-redir-", async (dir) => {
    const ref = newRef("login", "Desk");
    const original = JSON.stringify({
      ...credential,
      grantBinding: "redirect-test",
    });
    saveSecrets(dir, new Map([[ref, original]]));
    const requests: string[] = [];
    const logs: string[] = [];
    const task = () =>
      runtimeServers(
        [
          {
            type: "http",
            name: "docs",
            url: resource,
            bearerEnv: ref,
            headersEnv: {},
          },
        ],
        caps,
        {},
        dir,
        {
          botName: "Desk",
          lookupHost,
          log: (line) => logs.push(line),
          fetchImpl: async (url, init) => {
            requests.push(String(url));
            assert.equal(init?.redirect, "error");
            return new Response("private-body", {
              status: 307,
              headers: { location: "https://foreign.example/private" },
            });
          },
        },
      );
    await assert.rejects(task(), /MCP credential/);
    await assert.rejects(task(), /MCP credential/);
    assert.deepEqual(requests, [credential.tokenEndpoint]);
    assert.equal(readSecret(dir, ref), original);
    assert.doesNotMatch(logs.join(" "), /synthetic|private|example|Desk|docs/);
  }));

test("The built-in OAuth health check uses the pinned route instead of resolving the host again with fetch", (t) =>
  withDir("fio-health-", async (dir) => {
    const ref = newRef("login", "Desk");
    saveSecrets(
      dir,
      new Map([
        [
          ref,
          JSON.stringify({ ...credential, expires: Date.now() + 3600_000 }),
        ],
      ]),
    );
    const destinations: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      destinations.push(String(url));
      return new Response(null, { status: 403 });
    });
    const { McpOauthProxy } = await import("../src/agents/mcp-proxy.js");
    t.mock.method(
      McpOauthProxy.prototype,
      "register",
      async (name: string) => ({
        type: "http",
        name,
        url: "http://127.0.0.1:10101/mcp",
        headers: [],
      }),
    );
    await checkMcpServers(
      [
        {
          type: "http",
          name: "docs",
          url: resource,
          bearerEnv: ref,
          headersEnv: {},
        },
      ],
      { dataDir: dir, env: {}, botName: "Desk", oauth: { lookupHost } },
    );
    assert.deepEqual(destinations, ["http://127.0.0.1:10101/mcp"]);
  }));
