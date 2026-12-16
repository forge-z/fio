import assert from "node:assert/strict";
import { once } from "node:events";
import { Writable, Readable } from "node:stream";
import { AcpAgent } from "../src/agents/acp.js";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { createServer, request, type IncomingMessage } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeServers } from "../src/agents/mcp.js";
import { McpOauthProxy } from "../src/agents/mcp-proxy.js";
import {
  beginCustomOauthLogin,
  completeCustomOauthPaste,
} from "../src/custom-oauth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mcpTransport } from "../src/agents/mcp-health.js";
import { createSchedule, scheduleHistory } from "../src/schedule/schedules.js";
import {
  newRef,
  secretKind,
  saveSecrets,
  readSecret,
  refreshSecret,
} from "../src/secrets.js";
import { fakeBot, harness, readAgentLog, TSX, withDir } from "./helpers.js";
import { answer } from "./fixtures/mcp-fakes.js";

const origin = "https://93.184.216.34";
const resource = origin + "/team/mcp";
const name = "executor"; // The existing ACP fixture selects this server by name.
const botName = "test";
function setup() {
  const ref = newRef("login", botName);
  const servers = [
    {
      type: "http" as const,
      name,
      url: resource,
      bearerEnv: ref,
      headersEnv: {},
    },
  ];
  return { ref, servers };
}

test("a custom login cannot follow a server rename, bot change, or URL edit", () =>
  withDir("fio-custom-binding-", async (dir) => {
    const {
      ref,
      servers: [server],
    } = setup();
    saveSecrets(dir, new Map([[ref, JSON.stringify(await signIn())]]));
    for (const [bot, edited] of [
      [botName, { ...server, name: "other" }],
      ["other", server],
      [botName, { ...server, url: resource + "/other" }],
    ] as const) {
      await assert.rejects(
        runtimeServers([edited], { mcpCapabilities: { http: true } }, {}, dir, {
          botName: bot,
        }),
      );
    }
  }));
test("a warm custom OAuth route refreshes on use and persists the new grant for restart", () =>
  withDir("fio-custom-route-", async (dir) => {
    const { ref, servers } = setup();
    assert.equal(secretKind(ref), "login");
    const grant = await signIn();
    saveSecrets(dir, new Map([[ref, JSON.stringify(grant)]]));
    let exchanges = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      assert.equal(String(url), grant.tokenEndpoint);
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), grant.refresh);
      exchanges++;
      return Response.json({
        access_token: "synthetic-next",
        refresh_token: "synthetic-new",
        expires_in: 3600,
      });
    };
    let route: Parameters<McpOauthProxy["register"]>[1] | undefined;
    class MemoryProxy extends McpOauthProxy {
      override async register(
        server: string,
        r: Parameters<McpOauthProxy["register"]>[1],
      ) {
        route = r;
        return {
          name: server,
          type: "http" as const,
          url: "http://127.0.0.1/mcp",
          headers: [],
        };
      }
    }
    const options = { botName, fetchImpl, proxy: new MemoryProxy() };
    const resolve = () =>
      runtimeServers(
        servers,
        { mcpCapabilities: { http: true } },
        {},
        dir,
        options,
      );
    const specs = await resolve();
    assert.doesNotMatch(JSON.stringify(specs), /synthetic-|FIO_SAVED/);
    assert.ok(route);
    assert.equal(route.url, resource);
    const access = async () =>
      (await route!.prepareAccess(new AbortController().signal))();
    assert.equal(await access(), grant.access);
    assert.equal(exchanges, 0);
    refreshSecret(
      dir,
      ref,
      readSecret(dir, ref)!,
      JSON.stringify({ ...grant, expires: Date.now() - 1 }),
    );
    assert.equal(await access(), "synthetic-next");
    assert.equal(JSON.parse(readSecret(dir, ref)!).refresh, "synthetic-new");
    await resolve();
    assert.equal(await access(), "synthetic-next");
    assert.equal(exchanges, 1);
  }));

async function signIn() {
  const issuer = origin + "/auth";
  const options = {
    resource,
    bot: botName,
    name,
    fetchImpl: async (url: RequestInfo | URL, init?: RequestInit) => {
      switch (String(url)) {
        case resource:
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate":
                'Bearer resource_metadata="' + origin + '/meta"',
            },
          });
        case origin + "/meta":
          return Response.json({ resource, authorization_servers: [issuer] });
        case origin + "/.well-known/oauth-authorization-server/auth":
          return Response.json({
            issuer,
            authorization_endpoint: origin + "/authorize",
            token_endpoint: origin + "/token",
            registration_endpoint: origin + "/register",
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        case origin + "/register":
          return Response.json({ client_id: "client" });
        case origin + "/token": {
          const form = new URLSearchParams(String(init?.body));
          assert.equal(form.get("grant_type"), "authorization_code");
          assert.equal(form.get("resource"), resource);
          return Response.json({
            access_token: "synthetic-0",
            refresh_token: "synthetic-refresh-0",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        default:
          throw new Error("Unexpected OAuth destination");
      }
    },
  };
  const { url, credential } = await beginCustomOauthLogin(options);
  const query = new URL(url).searchParams;
  const callback =
    query.get("redirect_uri") +
    "?code=synthetic-code&state=" +
    query.get("state");
  return completeCustomOauthPaste(credential, callback, options);
}

test("custom sign-in survives warm ACP expiry and a relay restart before cron", (t) =>
  withDir("fio-custom-cron-", async (dir) => {
    const { ref, servers } = setup();
    const grant = await signIn();
    saveSecrets(dir, new Map([[ref, JSON.stringify(grant)]]));
    let generation = 0;
    const probes: string[] = [];
    const upstream = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const json = (data: unknown) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(data));
      if (req.url === "/token") {
        const form = new URLSearchParams(body);
        if (
          form.get("grant_type") !== "refresh_token" ||
          form.get("refresh_token") !== "synthetic-refresh-" + generation ||
          form.get("resource") !== resource
        )
          return res.writeHead(400).end();
        generation++;
        return json({
          access_token: "synthetic-" + generation,
          refresh_token: "synthetic-refresh-" + generation,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (
        req.url !== "/team/mcp" ||
        req.headers.authorization !== "Bearer synthetic-" + generation
      )
        return res.writeHead(401).end();
      const message = JSON.parse(body);
      probes.push(message.method + " " + generation);
      if (message.method === "tools/list") return json(answer(message));
      if (
        message.method === "tools/call" &&
        message.params.name === "lookup" &&
        message.params.arguments.marker === "cobalt"
      )
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: "found" }] },
        });
      res.writeHead(400).end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    const local = "http://127.0.0.1:" + address.port;
    const transport = t.mock.method(
      https,
      "request",
      (
        url: URL,
        options: https.RequestOptions,
        respond: (res: IncomingMessage) => void,
      ) => {
        assert.equal(url.origin, origin);
        const { method, headers, signal } = options;
        return request(
          local + url.pathname,
          { method, headers, signal, agent: false },
          respond,
        );
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      transport.mock.restore();
      syncBuiltinESMExports();
      upstream.closeAllConnections();
      upstream.close();
    });
    const bot = fakeBot(
      dir,
      { mcpServers: servers },
      { FAKE_RESOURCE: resource, FAKE_ORIGIN: local },
    );
    bot.agent.args = [
      "--import",
      TSX,
      fileURLToPath(new URL("./fixtures/oauth-agent.ts", import.meta.url)),
    ];
    const expire = () => {
      const previous = readSecret(dir, ref)!;
      refreshSecret(
        dir,
        ref,
        previous,
        JSON.stringify({ ...JSON.parse(previous), expires: Date.now() - 1 }),
      );
    };
    const live = await harness(dir, bot, { env: {} });
    try {
      await live.channel.push("remember cobalt");
      await live.relay.idle();
      assert.deepEqual(live.channel.texts(), ["first ok"]);
      expire();
      await live.channel.push("recall the marker");
      await live.relay.idle();
      assert.deepEqual(live.channel.texts(), ["first ok", "cobalt ok"]);
      assert.deepEqual(
        readAgentLog(dir).map((e) => e.method),
        ["session/new", "session/prompt", "session/prompt"],
      );
      assert.doesNotMatch(
        JSON.stringify([live.logs, live.channel.sent]),
        /synthetic-|FIO_SAVED/,
      );
    } finally {
      await live.close();
    }
    expire();
    const cron = await harness(dir, bot, { env: {} });
    try {
      const scope = { bot: botName, chat_id: "42", timezone: "UTC" };
      const { id } = createSchedule(
        cron.store,
        scope,
        "remember cobalt",
        { cron: "* * * * *" },
        cron.clock.now,
        {},
      );
      cron.clock.now += 60000;
      await cron.relay.tick();
      await cron.relay.idle();
      assert.deepEqual(cron.channel.texts(), ["first ok"]);
      assert.equal(
        scheduleHistory(cron.store, scope, id)[0].state,
        "succeeded",
      );
      assert.deepEqual(
        probes,
        [0, 1, 2].flatMap((n) => ["tools/list " + n, "tools/call " + n]),
      );
      assert.equal(
        JSON.parse(readSecret(dir, ref)!).refresh,
        "synthetic-refresh-2",
      );
      assert.doesNotMatch(
        JSON.stringify([cron.logs, cron.channel.sent]),
        /synthetic-|FIO_SAVED/,
      );
    } finally {
      await cron.close();
    }
  }));

// Exercise the real relay, scheduler and SDK even where the test runner
// has no loopback sockets or ACP child pipes. Only the agent and I/O are fake.
test("warm SDK calls and a scheduled run after restart use refreshed OAuth access", (t) =>
  withDir("fio-custom-client-", async (dir) => {
    const { ref, servers } = setup();
    const grant = await signIn();
    saveSecrets(dir, new Map([[ref, JSON.stringify(grant)]]));
    let generation = 0;
    const calls: string[] = [];
    const exchange = t.mock.method(
      https,
      "request",
      (
        url: URL,
        options: https.RequestOptions,
        reply: (res: Readable) => void,
      ) => {
        assert.equal(url.href, grant.tokenEndpoint);
        assert.equal(options.method, "POST");
        return new Writable({
          write(chunk, _encoding, done) {
            const form = new URLSearchParams(String(chunk));
            assert.equal(form.get("resource"), resource);
            assert.equal(
              form.get("refresh_token"),
              "synthetic-refresh-" + generation,
            );
            generation++;
            const tokens = {
              access_token: "synthetic-" + generation,
              refresh_token: "synthetic-refresh-" + generation,
              expires_in: 3600,
            };
            reply(
              Object.assign(
                Readable.from([Buffer.from(JSON.stringify(tokens))]),
                { statusCode: 200, headers: {} },
              ),
            );
            done();
          },
        });
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      exchange.mock.restore();
      syncBuiltinESMExports();
    });
    let sessions = 0;
    t.mock.method(AcpAgent, "start", async () => {
      const client = new Client({ name: "fixture", version: "1.0.0" });
      const mcpProxy = new McpOauthProxy();
      let route: Parameters<McpOauthProxy["register"]>[1];
      t.mock.method(
        mcpProxy,
        "register",
        async (name: string, r: typeof route) => {
          route = r;
          return {
            name,
            type: "http",
            url: "http://127.0.0.1/mcp",
            headers: [],
          };
        },
      );
      return {
        alive: true,
        exited: new Promise(() => {}),
        capabilities: { mcpCapabilities: { http: true } },
        mcpProxy,
        choose: async () => [],
        async newSession(_cwd: string, specs: acp.McpServer[]) {
          const spec = specs.find((s) => s.name === name)!;
          assert.doesNotMatch(JSON.stringify(spec), /synthetic-|FIO_SAVED/);
          await client.connect(
            mcpTransport(servers[0], spec, {
              fetch: async (url, init) => {
                assert.equal(String(url), "http://127.0.0.1/mcp");
                assert.equal(route.url, resource);
                if (init?.method !== "POST")
                  return new Response(null, { status: 405 });
                const message = JSON.parse(String(init.body));
                if (message.method === "notifications/initialized")
                  return new Response(null, { status: 202 });
                const token = (
                  await route.prepareAccess(new AbortController().signal)
                )();
                assert.equal(token, "synthetic-" + generation);
                if (message.method.startsWith("tools/"))
                  calls.push(message.method + " " + generation);
                if (message.method === "tools/call") {
                  assert.equal(message.params.name, "lookup");
                  return Response.json({
                    jsonrpc: "2.0",
                    id: message.id,
                    result: { content: [{ type: "text", text: "found" }] },
                  });
                }
                return Response.json(answer(message));
              },
            }),
          );
          return { sessionId: "session-" + ++sessions };
        },
        async prompt(
          _id: string,
          _prompt: unknown,
          update: (value: acp.SessionUpdate) => void,
        ) {
          const { tools } = await client.listTools();
          const result = await client.callTool({
            name: tools[0].name,
            arguments: {},
          });
          assert.deepEqual(result.content, [{ type: "text", text: "found" }]);
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "found" },
          });
          return { stopReason: "end_turn", text: "found" };
        },
        async close() {
          await client.close();
          mcpProxy.close();
        },
      };
    });
    const expire = () => {
      const previous = readSecret(dir, ref)!;
      refreshSecret(
        dir,
        ref,
        previous,
        JSON.stringify({ ...JSON.parse(previous), expires: 0 }),
      );
    };
    const bot = fakeBot(dir, { mcpServers: servers });
    const live = await harness(dir, bot, { env: {} });
    try {
      for (const text of ["first", "second"]) {
        await live.channel.push(text);
        await live.relay.idle();
        expire();
      }
      assert.deepEqual(live.channel.texts(), ["found", "found"]);
      assert.equal(sessions, 1);
    } finally {
      await live.close();
    }
    const cron = await harness(dir, bot, { env: {} });
    try {
      const scope = { bot: botName, chat_id: "42", timezone: "UTC" };
      const { id } = createSchedule(
        cron.store,
        scope,
        "look up",
        { cron: "* * * * *" },
        cron.clock.now,
        {},
      );
      cron.clock.now += 60000;
      await cron.relay.tick();
      await cron.relay.idle();
      assert.deepEqual(cron.channel.texts(), ["found"]);
      assert.equal(
        scheduleHistory(cron.store, scope, id)[0].state,
        "succeeded",
      );
      assert.equal(sessions, 2);
      assert.deepEqual(
        calls,
        [0, 1, 2].flatMap((n) => ["tools/list " + n, "tools/call " + n]),
      );
      assert.equal(
        JSON.parse(readSecret(dir, ref)!).refresh,
        "synthetic-refresh-2",
      );
    } finally {
      await cron.close();
    }
  }));
