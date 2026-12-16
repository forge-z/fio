import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { checkMcpServers } from "../src/agents/mcp-health.js";
import { parseConfig } from "../src/config.js";
import {
  beginCustomOauthLogin,
  completeCustomOauthPaste,
} from "../src/custom-oauth.js";
import { manage } from "../src/manage.js";
import { send } from "../src/mcp-oauth.js";
import { Relay } from "../src/relay.js";
import { newRef, saveSecrets } from "../src/secrets.js";
import { Store } from "../src/store.js";
import { assertPublicNetworkUrl, LocalPageError } from "../src/web/local.js";
import { startHttpMcp } from "./fixtures/mcp-fakes.js";
import { FakeChannel, withDir } from "./helpers.js";

const host = "mcp.example.test";
const issuer = "https://" + host;
const resource = issuer + "/mcp";
const cgnat = "100.122.5.17";
const botYaml = "bots:\n  - name: demo\n    channel: {type: console}\n";
const yaml = botYaml + "    agent: {command: example}\n";
const configured = "mcp_private_hosts: MCP.Example.Test, mcp.example.test\n";
const parse = (line: string, baseDir = "/srv/fio") =>
  parseConfig(line + yaml, { baseDir, env: {} });
const options = (line = configured, ...addresses: string[]) => ({
  privateHosts: parse(line).mcpPrivateHosts,
  lookupHost: async () => addresses.map((address) => ({ address })),
  fetchImpl: async () => Response.json({}),
});

test("private MCP host config is case-insensitive, deduplicated and empty by default", () => {
  assert.deepEqual(parse(configured).mcpPrivateHosts, [host]);
  for (const line of ["", "mcp_private_hosts:\n", 'mcp_private_hosts: "  "\n'])
    assert.deepEqual(parse(line).mcpPrivateHosts, []);
});

test("invalid private MCP host entries fail at config load", () => {
  for (const entry of [
    "*.example.test",
    "100.122.5.17",
    "127.1",
    '"fc00::1"',
    "example.test:443",
    "https://example.test",
    "example.test/mcp",
    "example.test?x",
    '"example.test#x"',
    "user@example.test",
    "single-label",
    "example..test",
    "example.test.",
    "example.test,",
    "example.test,,other.example.test",
    "[mcp.example.test]",
    "3",
    "true",
    "null",
    "!!null",
    "|-\n  ",
    ">-\n  mcp.example.test,\n  second.example.test",
    "mcp.example.test,\n  second.example.test",
  ])
    assert.throws(
      () => parse("mcp_private_hosts: " + entry + "\n"),
      /mcp_private_hosts/,
      entry,
    );
});

test("MCP OAuth allows only the configured hostname and approved addresses, never on HTTP or a nonstandard port", async () => {
  for (const address of [
    "10.0.0.1",
    "172.16.0.1",
    "192.168.0.1",
    cgnat,
    "fc00::1",
    "fd7a:115c:a1e0::1",
    "93.184.216.34",
  ])
    await send(resource, options(configured, address));
  await send(resource, options(configured, cgnat, "fd7a:115c:a1e0::1"));

  for (const [url, line, addresses] of [
    [resource, "", [cgnat]],
    ["https://sub." + host + "/mcp", configured, [cgnat]],
    ["https://" + host + "./mcp", configured, [cgnat]],
    ["https://other.example.test/mcp", configured, ["10.0.0.1"]],
    ["http://" + host + "/mcp", configured, [cgnat]],
    [issuer + ":444/mcp", configured, [cgnat]],
    [resource, configured, []],
    [resource, configured, ["93.184.216.34", cgnat]],
    [resource, configured, [cgnat, "127.0.0.1"]],
    ...[
      "127.0.0.1",
      "169.254.169.254",
      "0.0.0.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "fd00::1%eth0",
      "::ffff:100.122.5.17",
    ].map((ip) => [resource, configured, [ip]] as const),
  ] as const)
    await assert.rejects(send(url, options(line, ...addresses)), {
      category: /^(denied|invalid)$/,
    });

  await assert.rejects(
    assertPublicNetworkUrl(
      new URL(resource),
      options(configured, cgnat).lookupHost,
    ),
    LocalPageError,
  );
});

const metadata = {
  issuer,
  authorization_endpoint: issuer + "/authorize",
  token_endpoint: issuer + "/token",
  registration_endpoint: issuer + "/register",
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
};
const login = { bot: "demo", name: "private", resource };

function assertPinned(url: URL, init: https.RequestOptions) {
  assert.equal(url.hostname, host);
  assert.equal(init.agent, false);
  const lookup = init.lookup as (
    hostname: string,
    options: { all: false },
    cb: (error: Error | null, address: string, family: number) => void,
  ) => void;
  lookup(host, { all: false }, (error, address, family) => {
    assert.ifError(error);
    assert.equal(address, cgnat);
    assert.equal(family, 4);
  });
}

function transport(
  t: TestContext,
  answer: (url: URL, body: string) => Response,
) {
  const calls: string[] = [];
  const mock = t.mock.method(
    https,
    "request",
    (
      url: URL,
      init: https.RequestOptions,
      respond: (res: Readable) => void,
    ) => {
      assertPinned(url, init);
      calls.push(url.pathname);
      let body = "";
      return new Writable({
        write(chunk, _encoding, done) {
          body += String(chunk);
          done();
        },
        final(done) {
          void Promise.resolve()
            .then(async () => {
              const response = answer(url, body);
              const content = Buffer.from(await response.arrayBuffer());
              respond(
                Object.assign(Readable.from([content]), {
                  statusCode: response.status,
                  headers: Object.fromEntries(response.headers),
                }),
              );
            })
            .then(() => done(), done);
        },
      });
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

function answerLogin(url: URL, body: string) {
  switch (url.pathname) {
    case "/mcp":
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer resource_metadata="' + issuer + '/metadata"',
        },
      });
    case "/metadata":
      return Response.json({ resource, authorization_servers: [issuer] });
    case "/.well-known/oauth-authorization-server":
      return Response.json(metadata);
    case "/register":
      assert.equal(JSON.parse(body).token_endpoint_auth_method, "none");
      return Response.json({ client_id: "synthetic-client" });
    case "/token":
      assert.equal(new URLSearchParams(body).get("code"), "synthetic-code");
      return Response.json({
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_in: 3600,
      });
    default:
      return assert.fail("unexpected request " + url.pathname);
  }
}

function callbackFor(url: string, state: string) {
  return (
    new URL(url).searchParams.get("redirect_uri") +
    "?" +
    new URLSearchParams({ code: "synthetic-code", state, iss: issuer })
  );
}

test("a configured tailnet hostname completes DCR and PKCE login with its DNS answer pinned", async (t) => {
  let dnsAnswer = cgnat;
  const oauth = {
    ...login,
    privateHosts: parse(configured).mcpPrivateHosts,
    lookupHost: async () => [{ address: dnsAnswer }],
  };
  const calls = transport(t, answerLogin);
  const { credential, url } = await beginCustomOauthLogin(oauth);
  const auth = new URL(url);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  const callback = callbackFor(url, credential.pending!.state);
  const result = await completeCustomOauthPaste(credential, callback, {
    ...oauth,
    lookupHost: async () => {
      const checked = await oauth.lookupHost();
      dnsAnswer = "127.0.0.1";
      return checked;
    },
  });
  assert.equal(result.access, "synthetic-access");
  assert.equal(dnsAnswer, "127.0.0.1");
  assert.deepEqual(calls, [
    "/mcp",
    "/metadata",
    "/.well-known/oauth-authorization-server",
    "/register",
    "/token",
  ]);
  await assert.rejects(completeCustomOauthPaste(credential, callback, oauth));
  assert.equal(calls.length, 5);
});

test("private OAuth token and registration endpoints on a different, unlisted host are refused", async () => {
  for (const field of ["token_endpoint", "registration_endpoint"] as const) {
    const calls: string[] = [];
    await assert.rejects(
      beginCustomOauthLogin({
        ...login,
        ...options(configured, cgnat),
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          calls.push(url.hostname);
          if (url.pathname === "/.well-known/oauth-authorization-server")
            return Response.json({
              ...metadata,
              [field]: "https://other.example.test/" + field,
            });
          return answerLogin(url, "");
        },
      }),
      /Could not start sign-in/,
    );
    assert.deepEqual(calls, [host, host, host]);
  }
});

test("runtime health, setup --check and /status reach the configured private OAuth server without counting 401 as connected", (t) =>
  withDir("fio-private-mcp-", async (dir) => {
    const ref = newRef("login", "demo");
    const file = join(dir, "fio.yaml");
    const raw =
      "mcp_private_hosts: " +
      [
        host,
        "first-private.host.example.test",
        "second-private.host.example.test",
      ].join(", ") +
      "\n" +
      yaml +
      "    mcp_servers:\n" +
      "      - {name: private, type: http, url: " +
      resource +
      ", bearer_env: " +
      ref +
      "}\n";
    writeFileSync(file, raw);
    const lookup = t.mock.method(dns, "lookup", async (hostname: string) => {
      assert.equal(hostname, host + ".");
      return [{ address: cgnat, family: 4 }];
    });
    syncBuiltinESMExports();
    t.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
    });
    const allowed = await startHttpMcp("ok");
    const denied = await startHttpMcp("401");
    let target = allowed;
    const mock = t.mock.method(
      https,
      "request",
      (
        url: URL,
        init: https.RequestOptions,
        respond: (res: IncomingMessage) => void,
      ) => {
        assert.equal(url.href, resource);
        assertPinned(url, init);
        const { method, headers, signal } = init;
        return httpRequest(
          target.url,
          { method, headers, signal, agent: false },
          respond,
        );
      },
    );
    syncBuiltinESMExports();
    t.after(async () => {
      mock.mock.restore();
      syncBuiltinESMExports();
      await Promise.all([allowed.close(), denied.close()]);
    });
    const oauth = {
      ...login,
      ...options(configured, cgnat),
      fetchImpl: (async (url, init) =>
        answerLogin(
          new URL(String(url)),
          String(init?.body ?? ""),
        )) satisfies typeof fetch,
    };
    const { credential, url } = await beginCustomOauthLogin(oauth);
    const grant = await completeCustomOauthPaste(
      credential,
      callbackFor(url, credential.pending!.state),
      oauth,
    );
    saveSecrets(join(dir, "data"), new Map([[ref, JSON.stringify(grant)]]));
    const config = parseConfig(raw, { baseDir: dir, env: {} });
    const bot = config.bots[0]!;
    const checked = await checkMcpServers(bot.mcpServers, {
      botName: bot.name,
      env: {},
      dataDir: config.dataDir,
      oauth: { privateHosts: config.mcpPrivateHosts },
    });
    assert.deepEqual(
      checked[0]!.health,
      { state: "connected", tools: 2 },
      allowed.methods.join(", "),
    );
    target = denied;
    const logs: string[] = [];
    t.mock.method(console, "log", (...parts: unknown[]) =>
      logs.push(parts.join(" ")),
    );
    await manage(file, "mcp", ["--bot", bot.name, "--check"]);
    assert.match(logs.join("\n"), /needs sign-in \(access was refused\)/);

    const store = new Store(join(config.dataDir, "fio.sqlite"));
    const channel = new FakeChannel("console");
    const relay = new Relay({
      bot,
      store,
      channel,
      mcpPrivateHosts: config.mcpPrivateHosts,
    });
    await relay.start();
    try {
      await channel.push("/status");
      await relay.idle();
      assert.match(
        channel.texts().at(-1)!,
        /needs sign-in \(access was refused\)/,
      );
      assert.deepEqual(denied.methods, ["initialize", "initialize"]);
    } finally {
      await relay.stop();
      store.close();
    }
    await manage(file, "mcp", [
      "--bot",
      bot.name,
      "--add",
      "notes",
      "--command",
      "notes",
    ]);
    const saved = readFileSync(file, "utf8");
    assert.equal(saved.split("\n")[0], raw.split("\n")[0]);
    assert.deepEqual(
      parseConfig(saved, { baseDir: dir, env: {} }).mcpPrivateHosts,
      config.mcpPrivateHosts,
    );
  }));
