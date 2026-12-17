import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestListener,
} from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpAgent, AgentExited } from "../src/agents/acp.js";
import { McpOauthProxy } from "../src/agents/mcp-proxy.js";
import { WHATSAPP_AGENT_DEFAULTS } from "../src/channels/whatsapp-agent.js";
import { botDefaults } from "../src/config.js";
import { createSchedule, scheduleHistory } from "../src/schedule/schedules.js";
import { runtimeServers } from "../src/agents/mcp.js";
import { prepareSetupSwitch } from "../src/harness-switch.js";
import { EXECUTOR_MCP_URL } from "../src/mcp-oauth.js";
import { HANDOFF_PROMPT } from "../src/relay.js";
import {
  newRef,
  readSecret,
  refreshSecret,
  saveSecrets,
} from "../src/secrets.js";
import { fakeBot, harness, readAgentLog, TSX, withDir } from "./helpers.js";
import { answer } from "./fixtures/mcp-fakes.js";

// A literal passes public-address validation without DNS. The ACP fixture
// routes this exact resource to loopback and rejects all non-local requests.
const resource = "https://93.184.216.34/mcp?connection=demo";
const agent = fileURLToPath(
  new URL("./fixtures/oauth-agent.ts", import.meta.url),
);

// Intercept both transports before opening the proxy. The real client and
// server streams only ever connect to numeric loopback addresses.
async function mockUpstream(
  t: TestContext,
  handle: RequestListener,
  target = resource,
) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const url = new URL(target);
  const local = origin + url.pathname + url.search;
  const calls: https.RequestOptions[] = [];
  const localFetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), target);
      assert.equal(init?.redirect, "error");
      calls.push({
        headers: Object.fromEntries(new Headers(init?.headers)),
        signal: init?.signal ?? undefined,
      });
      const response = await localFetch(local, init);
      return new Response(response.body, response);
    },
  );
  const transport = t.mock.method(
    https,
    "request",
    (
      input: URL,
      options: https.RequestOptions,
      respond: (res: IncomingMessage) => void,
    ) => {
      assert.equal(input.href, target);
      calls.push(options);
      const { method, headers, signal } = options;
      return httpRequest(
        local,
        { method, headers, signal, agent: false },
        respond,
      );
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    transport.mock.restore();
    syncBuiltinESMExports();
    server.closeAllConnections();
    server.close();
  });
  return { origin, calls, localFetch };
}

function setup(dir: string) {
  const ref = newRef("oauth", "test");
  const credential = {
    type: "oauth",
    executorUrl: resource,
    resource,
    issuer: "https://issuer.example",
    tokenEndpoint: "https://issuer.example/token",
    clientId: "fixture",
    access: "synthetic-before",
    refresh: "synthetic-original",
    expires: Date.now() + 3600000,
    organizationId: "org",
    connectionId: "demo",
    mode: "native",
    grantBinding: "synthetic-binding",
  };
  saveSecrets(dir, new Map([[ref, JSON.stringify(credential)]]));
  const servers = [
    {
      type: "http" as const,
      name: "executor",
      url: EXECUTOR_MCP_URL,
      bearerEnv: ref,
      headersEnv: {},
    },
  ];
  return { ref, credential, servers };
}

for (const load of ["unsupported", "already loaded"])
  test(`warm ACP retains context across Executor refresh (load ${load})`, (t) =>
    withDir("fio-oauth-session-", async (dir) => {
      const { ref, credential, servers } = setup(dir);
      let current = credential.access;
      const exchanges: string[] = [];
      const probes: string[] = [];
      const { origin, calls } = await mockUpstream(t, async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const message = JSON.parse(body);
        const valid = req.headers.authorization === "Bearer " + current;
        const bound =
          req.url === "/mcp?connection=demo" &&
          (message.method !== "tools/call" ||
            (message.params.name === "lookup" &&
              message.params.arguments.marker === "cobalt"));
        probes.push(
          `${message.method} ${!bound ? "unbound" : valid ? "accepted" : "stale"}`,
        );
        if (!bound || !valid) return res.writeHead(401).end();
        const reply =
          message.method === "tools/call"
            ? {
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: "done" }] },
              }
            : answer(message);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(reply));
      });
      const bot = fakeBot(
        dir,
        { mcpServers: servers },
        {
          FAKE_AGENT_LOAD: load === "unsupported" ? "0" : "1",
          FAKE_ORIGIN: origin,
          FAKE_RESOURCE: resource,
        },
      );
      bot.agent.args = ["--import", TSX, agent];
      const h = await harness(dir, bot, { env: {} });
      const send = async (text: string) => {
        await h.channel.push(text);
        await h.relay.idle();
      };
      try {
        await send("remember cobalt");
        const first = h.store.activeSession("test", "42")!;
        const pair = ["tools/list accepted", "tools/call accepted"];
        assert.deepEqual(probes, pair);
        assert.deepEqual(h.channel.texts(), ["first ok"]);

        // Another consumer of the same grant crosses the refresh threshold.
        // Exercise the real exchange, whoami checks and atomic persistence.
        await runtimeServers(
          servers,
          { mcpCapabilities: { http: true } },
          {},
          dir,
          {
            now: credential.expires,
            lookupHost: async () => [{ address: "93.184.216.34" }],
            fetchImpl: async (url, init) => {
              if (
                String(url) === credential.tokenEndpoint &&
                init?.method === "POST"
              ) {
                exchanges.push("refresh");
                const form = new URLSearchParams(String(init.body));
                assert.ok(form.get("refresh_token") === credential.refresh);
                assert.equal(form.get("grant_type"), "refresh_token");
                assert.equal(form.get("resource"), resource);
                current = "synthetic-after";
                return Response.json({
                  access_token: current,
                  refresh_token: "synthetic-rotated",
                  expires_in: 3600,
                });
              }
              exchanges.push("whoami");
              assert.equal(
                String(url),
                resource.replace("/mcp?", "/mcp/whoami?"),
              );
              assert.ok(
                new Headers(init?.headers).get("authorization") ===
                  "Bearer " + current,
              );
              return Response.json({
                access: { kind: "connection", id: "demo" },
                organization: { id: "org" },
                mode: "native",
              });
            },
          },
        );
        const saved = JSON.parse(readSecret(dir, ref)!);
        assert.ok(
          saved.access === current && saved.refresh === "synthetic-rotated",
        );
        assert.ok(saved.grantBinding === credential.grantBinding);

        await send("recall the marker");
        const last = h.store.activeSession("test", "42")!;
        assert.equal(last.id, first.id);
        assert.equal(last.session_id, first.session_id);
        assert.equal(last.turns, 2);
        const events = readAgentLog(dir);
        assert.deepEqual(
          events.map((e) => e.method),
          ["session/new", "session/prompt", "session/prompt"],
        );
        assert.ok(events.every((e) => e.params.sessionId === first.session_id));
        assert.deepEqual(exchanges, ["refresh", "whoami"]);
        assert.doesNotMatch(
          JSON.stringify([events, h.logs, h.channel.sent]),
          /synthetic-|FIO_SAVED_|Bearer /,
        );
        assert.match(h.channel.texts().at(-1)!, /^cobalt /);
        assert.deepEqual(probes, [...pair, ...pair]);
        assert.deepEqual(h.channel.texts(), ["first ok", "cobalt ok"]);
        assert.equal(calls.length, 4);
      } finally {
        await h.close();
      }
    }));

async function openProxy(
  t: TestContext,
  dir: string,
  upstream: RequestListener,
  proxy = new McpOauthProxy(),
) {
  const { credential, ref, servers } = setup(dir);
  t.after(() => proxy.close());
  const { calls, localFetch } = await mockUpstream(t, upstream);
  const [spec] = await runtimeServers(
    servers,
    { mcpCapabilities: { http: true } },
    {},
    dir,
    { proxy },
  );
  assert.ok("type" in spec && spec.type === "http");
  assert.match(spec.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.doesNotMatch(JSON.stringify(spec), /synthetic-|FIO_SAVED_|Bearer /);
  const headers = Object.fromEntries(
    spec.headers.map(({ name, value }) => [name, value]),
  );
  const request = (init: RequestInit = {}, suffix = "") =>
    localFetch(spec.url + suffix, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      ...init,
    });
  return { proxy, calls, request, headers, credential, ref };
}

test("a live MCP endpoint cannot follow a replacement grant or resource", (t) =>
  withDir("fio-oauth-binding-", async (dir) => {
    const { request, calls, credential, ref } = await openProxy(
      t,
      dir,
      (_req, res) => res.end(),
    );
    const other = resource.replace("93.184.216.34", "93.184.216.35");
    for (const change of [
      { grantBinding: "another" },
      { executorUrl: other, resource: other },
      { connectionId: "another" },
      { organizationId: "another" },
      { mode: "automatic" },
      { grantBinding: undefined },
    ]) {
      refreshSecret(
        dir,
        ref,
        readSecret(dir, ref)!,
        JSON.stringify({ ...credential, ...change }),
      );
      assert.equal((await request()).status, 502);
    }
    assert.equal(calls.length, 0);
  }));

test("MCP proxy limits requests, filters headers and never follows or retries failures", (t) =>
  withDir("fio-oauth-proxy-", async (dir) => {
    let status = 200;
    const { request, calls, headers, credential, proxy } = await openProxy(
      t,
      dir,
      (_req, res) =>
        res
          .writeHead(status, {
            "mcp-session-id": "session",
            "content-type": "application/json",
            "set-cookie": "private",
            "www-authenticate": "private",
            authorization: "private",
            location: "https://example.invalid",
            "x-secret": "private",
          })
          .end("reply"),
    );
    const invalid: RequestInit[] = [
      { headers: {} },
      { method: "PUT" },
      { method: "POST", body: "plain text" },
      { headers: { ...headers, authorization: "injected" } },
      { headers: { ...headers, origin: "https://example.invalid" } },
    ];
    for (const init of invalid) assert.equal((await request(init)).status, 403);
    assert.equal((await request({}, "?override")).status, 403);
    assert.equal((await request({}, "/other")).status, 403);
    assert.equal(calls.length, 0);
    const response = await request({
      headers: {
        ...headers,
        "mcp-session-id": "session",
        "x-secret": "private",
      },
    });
    assert.equal(await response.text(), "reply");
    assert.equal(response.headers.get("mcp-session-id"), "session");
    for (const name of [
      "set-cookie",
      "www-authenticate",
      "authorization",
      "location",
      "x-secret",
    ])
      assert.equal(response.headers.get(name), null);
    const sent = new Headers(calls[0].headers as Record<string, string>);
    assert.equal(sent.get("mcp-session-id"), "session");
    assert.ok(sent.get("authorization") === "Bearer " + credential.access);
    for (const name of [...Object.keys(headers), "x-secret"])
      assert.equal(sent.has(name), false);
    status = 307;
    assert.equal((await request({ method: "DELETE" })).status, 502);
    status = 401;
    const denied = await request({
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(denied.status, 401);
    assert.equal(await denied.text(), "");
    assert.equal(calls.length, 3);
    proxy.reset();
    assert.equal((await request()).status, 403);
  }));

for (const change of ["rotation", "denial"])
  test(`delayed POST after ${change} forwards exactly once or fails closed`, async (t) => {
    const received: string[] = [];
    const { calls } = await mockUpstream(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received.push(body);
      res.end("ok");
    });
    const proxy = new McpOauthProxy();
    t.after(() => proxy.close());
    let access = "synthetic-before";
    const spec = await proxy.register("executor", {
      url: resource,
      prepareAccess: async () => () => {
        if (!access) throw new Error("grant denied");
        return access;
      },
    });
    const body = '{"method":"tools/call","id":1}';
    const accepted = once(proxy["server"]!, "request");
    const post = httpRequest(spec.url, {
      method: "POST",
      agent: false,
      signal: AbortSignal.timeout(5000),
      headers: {
        [spec.headers[0].name]: spec.headers[0].value,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    });
    const response = once(post, "response");
    post.flushHeaders();
    await accepted;
    // Let the header handler and its promise continuations run without data.
    await new Promise((resolve) => setImmediate(resolve));
    access = change === "rotation" ? "synthetic-after" : "";
    post.end(body);
    const [reply] = await response;
    reply.resume();
    await once(reply, "end");
    if (change === "denial") {
      assert.equal(reply.statusCode, 502);
      assert.equal(calls.length, 0);
      assert.deepEqual(received, []);
    } else {
      assert.equal(reply.statusCode, 200);
      assert.equal(calls.length, 1);
      assert.deepEqual(received, [body]);
      const sent = new Headers(calls[0].headers as Record<string, string>);
      assert.ok(sent.get("authorization") === "Bearer " + access);
    }
  });

test("MCP streams arrive before completion and agent shutdown aborts upstream", (t) =>
  withDir("fio-oauth-stream-", async (dir) => {
    const { request, proxy, calls } = await openProxy(t, dir, (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
    });
    const stream = (await request()).body!.getReader();
    assert.equal(
      new TextDecoder().decode((await stream.read()).value),
      "data: first\n\n",
    );
    const signal = calls[0].signal;
    assert.equal(signal?.aborted, false);
    proxy.close();
    assert.equal(signal?.aborted, true);
    await assert.rejects(request());
  }));

test("MCP connects only to the checked public address while keeping the TLS hostname", async (t) => {
  const target = "https://executor.example/mcp?connection=demo";
  const address = "2606:4700:4700::1111";
  let answers = [{ address }];
  const resolver = t.mock.method(dns, "lookup", async (host: string) => {
    assert.equal(host, "executor.example.");
    return answers;
  });
  t.after(() => {
    resolver.mock.restore();
    syncBuiltinESMExports();
  });
  const { calls, localFetch } = await mockUpstream(
    t,
    (_req, res) => res.end("ok"),
    target,
  );
  const proxy = new McpOauthProxy();
  t.after(() => proxy.close());
  const spec = await proxy.register("executor", {
    url: target,
    prepareAccess: async () => () => "synthetic-token",
  });
  assert.match(spec.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const request = () =>
    localFetch(spec.url, {
      headers: Object.fromEntries(
        spec.headers.map(({ name, value }) => [name, value]),
      ),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  assert.equal(await (await request()).text(), "ok");
  const options = calls[0];
  assert.equal(options.agent, false);
  assert.notEqual(options.rejectUnauthorized, false);
  assert.equal(
    options.servername ?? new URL(target).hostname,
    "executor.example",
  );
  assert.ok(options.lookup);
  // A second DNS resolution would now reach a private address.
  answers = [{ address }, { address: "127.0.0.1" }];
  for (const all of [false, true]) {
    const result = await new Promise((resolve, reject) =>
      options.lookup!("executor.example", { all }, (error, ip, family) =>
        error
          ? reject(error)
          : resolve(Array.isArray(ip) ? ip : { address: ip, family }),
      ),
    );
    const expected = { address, family: 6 };
    assert.deepEqual(result, all ? [expected] : expected);
  }
  assert.equal((await request()).status, 502);
  assert.equal(calls.length, 1);
});

test("shutdown revokes interactive and cron MCP before channel.stop waits", (t) =>
  withDir("fio-shutdown-", async (dir) => {
    const h = await harness(dir, fakeBot(dir), { env: {} });
    const live = new McpOauthProxy();
    const cron = new McpOauthProxy();
    const requests = [live, cron].map((proxy) => {
      const request = new AbortController();
      proxy["active"].add(request);
      return request.signal;
    });
    const chat = h.relay["chat"]({
      channel: "telegram",
      chatId: "42",
      senderId: "42",
      messageId: "1",
      text: "",
    });
    const close = t.mock.fn(async () => live.close());
    chat.agent = Object.assign(Object.create(AcpAgent.prototype), {
      mcpProxy: live,
      close,
    });
    const setup = (chat.setup = new AbortController());
    const controller = new AbortController();
    chat.starting = { controller, pending: Promise.resolve(chat.agent!) };
    // Scheduled agents close their proxy on the process abort signal.
    const task = (h.relay["taskAbort"] = new AbortController());
    task.signal.addEventListener("abort", () => cron.close());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stop = t.mock.method(h.channel, "stop", () => gate);
    const closing = h.close();
    try {
      assert.equal(stop.mock.callCount(), 1);
      assert.deepEqual(
        requests.map((s) => s.aborted),
        [true, true],
      );
      assert.ok(live["closed"] && cron["closed"]);
      assert.ok(setup.signal.aborted && controller.signal.aborted);
      assert.equal(close.mock.callCount(), 0);
    } finally {
      release();
      await closing;
    }
    assert.equal(close.mock.callCount(), 1);
  }));

for (const whatsapp of [false, true])
  test(`/stop drops queued model and effort setup before OAuth on ${whatsapp ? "WhatsApp" : "Telegram"}`, (t) =>
    withDir("fio-selection-", async (dir) => {
      const { servers } = setup(dir);
      const bot = fakeBot(dir, { mcpServers: servers });
      if (whatsapp)
        bot.channel = { ...WHATSAPP_AGENT_DEFAULTS, type: "whatsapp_agent" };
      const h = await harness(dir, bot, { env: {} });
      if (whatsapp)
        Object.assign(h.channel, {
          whatsappScope: "fixture",
          isPrivateOwner: () => true,
        });
      const proxy = new McpOauthProxy();
      const register = t.mock.method(proxy, "register", async () => ({
        name: "executor",
        type: "http",
        url: "http://fixture.invalid/mcp",
        headers: [],
      }));
      const start = t.mock.method(AcpAgent, "start", async () => ({
        alive: true,
        exited: new Promise(() => {}),
        mcpProxy: proxy,
        capabilities: { mcpCapabilities: { http: true } },
        close: async () => proxy.close(),
        newSession: async () => ({ sessionId: "fresh" }),
        choose: async () => [],
        configs: () => [],
        async prompt(...[, , update]: Parameters<AcpAgent["prompt"]>) {
          update?.({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "answer" },
          });
          return { text: "answer", stopReason: "end_turn" };
        },
      }));
      try {
        // Admit all three before the first queued task can run.
        await Promise.all(
          ["/model", "/thinking", "/stop"].map((text) => h.channel.push(text)),
        );
        await h.relay.idle();
        assert.deepEqual(
          [start.mock.callCount(), register.mock.callCount()],
          [0, 0],
        );
        assert.deepEqual(h.channel.texts(), ["Stopped."]);
        await h.channel.push("/stop");
        await h.relay.idle();
        assert.equal(h.channel.texts().at(-1), "Nothing to stop.");
        await h.channel.push("/thinking");
        await h.relay.idle();
        assert.equal(register.mock.callCount(), 1);
        await h.channel.push("continue");
        await h.relay.idle();
        assert.equal(h.channel.texts().at(-1), "answer");
      } finally {
        await h.close();
      }
    }));

test("/stop drops a queued selection callback only in its chat", (t) =>
  withDir("fio-selection-", async (dir) => {
    const h = await harness(dir, fakeBot(dir), { env: {} });
    Object.assign(h.channel, { showMenu: async () => "menu" });
    const configs = [
      {
        type: "select",
        id: "model",
        currentValue: "a",
        options: [{ value: "b" }],
      },
    ];
    t.mock.method(AcpAgent, "start", async () => ({
      alive: true,
      exited: new Promise(() => {}),
      mcpProxy: new McpOauthProxy(),
      capabilities: {},
      close: async () => {},
      newSession: async () => ({ sessionId: "session" }),
      choose: async () => configs,
      configs: () => configs,
    }));
    try {
      const chats = ["42", "100"];
      for (const id of chats) await h.channel.push("/model", id);
      await h.relay.idle();
      const clicks = chats.map((chatId) =>
        h.relay.receive({
          channel: "telegram",
          chatId,
          senderId: chatId,
          text: "",
          messageId: "menu",
          callbackData: [...h.relay["menus"].get(chatId)!.actions.keys()][0],
        }),
      );
      await h.channel.push("/stop");
      await Promise.all(clicks);
      await h.relay.idle();
      assert.equal(h.store.preferences("test", "100").model, "b");
      assert.equal(h.store.preferences("test", "42").model, undefined);
    } finally {
      await h.close();
    }
  }));

for (const action of ["closeAgents", "stop", "/stop"] as const)
  test(`${action} cancels pending interactive ACP startup before OAuth registration`, (t) =>
    withDir("fio-oauth-start-", async (dir) => {
      const { servers } = setup(dir);
      const h = await harness(dir, fakeBot(dir, { mcpServers: servers }), {
        env: {},
      });
      const proxy = new McpOauthProxy();
      const register = t.mock.method(proxy, "register", async () => {
        throw new Error("unexpected registration");
      });
      const close = t.mock.fn(async () => proxy.close());
      let release!: () => void;
      const initialized = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const starting = new Promise<void>((resolve) => (started = resolve));
      let signal: AbortSignal | undefined;
      const start = t.mock.method(
        AcpAgent,
        "start",
        async (options: { signal?: AbortSignal }) => {
          signal = options.signal;
          started();
          // Even a successful initialize can race cancellation before publication.
          await initialized;
          return {
            alive: true,
            exited: new Promise(() => {}),
            capabilities: { mcpCapabilities: { http: true } },
            mcpProxy: proxy,
            close,
          };
        },
      );
      try {
        await h.channel.push("hello");
        await starting;
        let closed = false;
        const closing = (
          action === "/stop" ? h.channel.push(action) : h.relay[action]()
        ).then(() => {
          closed = true;
        });
        if (action === "/stop") await closing;
        else await new Promise((resolve) => setImmediate(resolve));
        const aborted = signal?.aborted;
        const closedBeforeInit = closed;
        release();
        await closing;
        await h.relay.idle();
        assert.equal(start.mock.callCount(), 1);
        assert.equal(register.mock.callCount(), 0);
        assert.equal(aborted, true);
        assert.equal(closedBeforeInit, action === "/stop");
        if (action === "/stop")
          assert.deepEqual(h.channel.texts(), ["Stopped."]);
        assert.equal(close.mock.callCount(), 1);
        assert.equal(h.relay.liveAgents(), 0);
      } finally {
        release();
        await h.close();
      }
    }));

for (const [phase, active, next, expectedLoads] of [
  ["register", undefined, "1", 0],
  ["new", undefined, "2", 0],
  ["load", "original", "original", 1],
  ["failed load", "original", "original", 2],
  ["fallback", "original", "original", 2],
  ["preferences", "1", "1", 0],
] as const)
  test(`/stop during interactive ${phase} pauses MCP and drops only the stopped work`, (t) =>
    withDir("fio-oauth-setup-", async (dir) => {
      const { servers } = setup(dir);
      const h = await harness(dir, fakeBot(dir, { mcpServers: servers }), {
        env: {},
      });
      if (active === "original")
        h.store.startSession("test", "42", active, h.clock.now);
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const proxy = new McpOauthProxy();
      const request = new AbortController();
      async function wait() {
        proxy["active"].add(request);
        entered();
        await gate;
        proxy["active"].delete(request);
      }
      let registrations = 0;
      t.mock.method(proxy, "register", async () => {
        registrations++;
        if (
          phase === "register" ||
          (phase === "fallback" && registrations === 2)
        )
          await wait();
        return {
          name: "executor",
          type: "http",
          url: "http://127.0.0.1/mcp",
          headers: [],
        };
      });
      let loads = 0;
      let opens = 0;
      const closed: string[] = [];
      const prompts: string[] = [];
      const start = t.mock.method(AcpAgent, "start", async () => ({
        alive: true,
        exited: new Promise(() => {}),
        close: async () => proxy.close(),
        canLoad: true,
        capabilities: { mcpCapabilities: { http: true } },
        mcpProxy: proxy,
        async loadSession() {
          loads++;
          if (phase === "load" || phase === "failed load") await wait();
          if (
            loads === 1 &&
            (phase === "failed load" || phase === "fallback")
          ) {
            proxy.reset();
            throw new Error("session missing");
          }
        },
        async newSession() {
          const sessionId = String(++opens);
          if (phase === "new") await wait();
          return { sessionId };
        },
        async closeSession(id: string) {
          proxy.reset();
          closed.push(id);
        },
        async choose() {
          if (phase === "preferences") await wait();
          return [];
        },
        async prompt(id: string, blocks: { text: string }[]) {
          proxy.resume();
          prompts.push(id + ":" + blocks.map((block) => block.text).join(""));
          return { text: "answer", stopReason: "end_turn" };
        },
      }));
      try {
        await h.channel.push("discard");
        await waiting;
        await h.channel.push("queued");
        await h.channel.push("/stop");
        const paused = request.signal.aborted && proxy["paused"];
        release();
        await h.relay.idle();
        assert.equal(opens, phase === "new" || phase === "preferences" ? 1 : 0);
        assert.equal(registrations, phase === "fallback" ? 2 : 1);
        assert.equal(h.store.activeSession("test", "42")?.session_id, active);
        assert.deepEqual(closed, phase === "new" ? ["1"] : []);
        assert.equal(paused, true);
        assert.equal(proxy["paused"], true);
        assert.deepEqual(h.channel.texts(), ["Stopped."]);
        assert.equal(prompts.length, 0);
        await h.channel.push("continue");
        await h.relay.idle();
        assert.equal(start.mock.callCount(), 1);
        assert.equal(loads, expectedLoads);
        assert.equal(prompts.length, 1);
        assert.ok(prompts[0].startsWith(next + ":"));
        assert.match(prompts[0], /\ncontinue$/);
        assert.doesNotMatch(prompts[0], /discard|queued/);
        assert.equal(proxy["paused"], false);
      } finally {
        release();
        await h.close();
      }
    }));

for (const phase of [
  "prompt",
  "preferences",
  "closeSession",
  "automatic closeSession",
] as const)
  test(`/stop during handoff ${phase} cancels only that chat and preserves its session`, (t) =>
    withDir("fio-oauth-stop-", async (dir) => {
      const { servers } = setup(dir);
      const h = await harness(dir, fakeBot(dir, { mcpServers: servers }), {
        env: {},
      });
      let entered!: () => void;
      const bothWaiting = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const cancelled: string[] = [];
      const handoffs: string[] = [];
      const prompts: string[] = [];
      const loads: string[] = [];
      const requests = new Map<string, AbortController>();
      let sessions = 0;
      let rotating = false;
      const start = t.mock.method(AcpAgent, "start", async () => {
        const proxy = new McpOauthProxy();
        let alive = true;
        proxy["server"] = createServer();
        proxy["host"] = "127.0.0.1:1234";
        async function wait(id: string) {
          const request = new AbortController();
          proxy["active"].add(request);
          requests.set(id, request);
          if (requests.size === 2) entered();
          await gate;
          proxy["active"].delete(request);
        }
        return {
          get alive() {
            return alive;
          },
          exited: new Promise(() => {}),
          close: async () => proxy.close(),
          capabilities: { mcpCapabilities: { http: true } },
          mcpProxy: proxy,
          canLoad: true,
          loadSession: async (id: string) => loads.push(id),
          newSession: async () => ({ sessionId: String(++sessions) }),
          async closeSession(id: string) {
            proxy.reset();
            if (phase.endsWith("closeSession")) await wait(id);
            // A dead process would force automatic rotation to start another.
            if (phase === "automatic closeSession" && id === "1") alive = false;
          },
          async choose(id: string) {
            if (rotating && phase === "preferences" && !requests.has(id))
              await wait(id);
            return [];
          },
          cancel: AcpAgent.prototype.cancel,
          connection: {
            agent: {
              async notify(
                _method: unknown,
                { sessionId }: { sessionId: string },
              ) {
                cancelled.push(sessionId);
              },
            },
          },
          async prompt(id: string, blocks: { text: string }[]) {
            proxy.resume();
            if (blocks[0].text === HANDOFF_PROMPT) {
              handoffs.push(id);
              if (phase === "prompt") await wait(id);
            } else prompts.push(id);
            // Even a successful reply racing /stop must not commit a handoff.
            return { text: "answer", stopReason: "end_turn" };
          },
        };
      });
      try {
        await h.channel.push("first");
        await h.relay.idle();
        await h.channel.push("second", "100");
        await h.relay.idle();
        h.channel.sent.length = 0;
        rotating = true;
        const automatic =
          phase === "preferences" || phase === "automatic closeSession";
        if (automatic) h.clock.now += 7 * 3600000;
        await h.channel.push(automatic ? "rotate" : "/new");
        await h.channel.push("/new", "100");
        await bothWaiting;
        await h.channel.push("/stop");
        const aborted = requests.get("1")!.signal.aborted;
        assert.equal(requests.get("2")!.signal.aborted, false);
        release();
        await h.relay.idle();
        assert.deepEqual(cancelled, phase === "prompt" ? ["1"] : []);
        assert.deepEqual(
          handoffs.sort(),
          phase === "preferences" ? ["2"] : ["1", "2"],
        );
        assert.equal(start.mock.callCount(), 2);
        assert.equal(h.store.activeSession("test", "42")?.session_id, "1");
        assert.deepEqual(
          h.store.all(
            "SELECT id FROM turns WHERE chat_id='42' AND kind='handoff'",
          ),
          [],
        );
        assert.equal(
          h.store.latestHandoff("test", "42", 0)?.text,
          phase.endsWith("closeSession") ? "answer" : undefined,
        );
        assert.equal(h.store.latestHandoff("test", "100", 0)?.text, "answer");
        assert.deepEqual(
          h.channel.sent.filter((m) => m.chatId === "42").map((m) => m.text),
          ["Stopped."],
        );
        assert.equal(sessions, 2);
        assert.equal(aborted, true);
        if (!automatic) {
          await h.channel.push("continue");
          await h.relay.idle();
          assert.deepEqual(loads, phase === "closeSession" ? ["1"] : []);
          assert.deepEqual(prompts, ["1", "2", "1"]);
        }
      } finally {
        release();
        await h.close();
      }
    }));

test("ACP self-cancellation pauses MCP until the next prompt", async () => {
  const proxy = new McpOauthProxy();
  const request = new AbortController();
  proxy["active"].add(request);
  let stopReason = "cancelled";
  const agent: AcpAgent = Object.assign(Object.create(AcpAgent.prototype), {
    mcpProxy: proxy,
    collectors: new Map(),
    connection: {
      agent: {
        request: async () => ({ stopReason }),
      },
    },
  });
  const result = await agent.prompt("session", []);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(proxy["paused"], true);
  assert.equal(request.signal.aborted, true);
  stopReason = "end_turn";
  await agent.prompt("session", []);
  assert.equal(proxy["paused"], false);
});

test("harness validation uses the agent's OAuth proxy and rejects missing grants", (t) =>
  withDir("fio-validation-", async (dir) => {
    const { servers } = setup(dir);
    const bot = botDefaults("test", dir);
    bot.agent.command = "fixture";
    bot.mcpServers = servers;
    const proxy = new McpOauthProxy();
    const local = {
      name: "executor",
      type: "http" as const,
      url: "http://127.0.0.1:1234/mcp",
      headers: [{ name: "x-fio-mcp-key", value: "fixture" }],
    };
    t.mock.method(proxy, "register", async () => local);
    const sessions: Parameters<AcpAgent["newSession"]>[1][] = [];
    t.mock.method(AcpAgent, "start", async () => ({
      capabilities: { mcpCapabilities: { http: true } },
      mcpProxy: proxy,
      async newSession(...[, specs]: Parameters<AcpAgent["newSession"]>) {
        sessions.push(specs);
        return { sessionId: String(sessions.length) };
      },
      async closeSession() {},
      async close() {},
    }));
    const validate = () =>
      prepareSetupSwitch({
        configFile: dir + "/fio.yaml",
        dataDir: dir,
        before: bot,
        after: bot,
        bots: [bot],
        env: {},
      });
    (await validate()).release();
    assert.deepEqual(
      sessions[1].find((s) => s.name === "executor"),
      local,
    );
    servers[0].bearerEnv = newRef("oauth", "missing");
    await assert.rejects(validate(), /MCP credential unavailable/);
    assert.equal(sessions.length, 3);
  }));

test("best-effort ACP close keeps the agent usable for the MCP validation session", async () => {
  const connection = new AbortController();
  const calls: string[] = [];
  const agent: AcpAgent = Object.assign(Object.create(AcpAgent.prototype), {
    options: {},
    capabilities: { sessionCapabilities: { close: {} } },
    mcpProxy: new McpOauthProxy(),
    sessionOptions: new Map(),
    connection: {
      signal: connection.signal,
      agent: {
        async request(method: string) {
          calls.push(method);
          if (method === "session/close") throw new Error("close failed");
          return { sessionId: String(calls.length) };
        },
      },
    },
    close: async () => connection.abort(),
  });
  const { sessionId } = await agent.newSession("/fixture", []);
  await agent.closeSession(sessionId);
  assert.equal(agent.alive, true);
  await agent.newSession("/fixture", [
    { name: "fixture", command: "fixture", args: [], env: [] },
  ]);
  assert.deepEqual(calls, ["session/new", "session/close", "session/new"]);
});

for (const outcome of ["rejection", "timeout"] as const)
  test(`/stop during ambiguous ACP close retires the process before resuming: ${outcome}`, (t) =>
    withDir("fio-close-", async (dir) => {
      const h = await harness(dir, fakeBot(dir), { env: {} });
      let closing!: () => void;
      const entered = new Promise<void>((resolve) => (closing = resolve));
      let reject!: (error: Error) => void;
      const request = new Promise<never>((_, fail) => (reject = fail));
      const calls: string[] = [];
      const automatic = outcome === "timeout";
      const prompts: string[] = [];
      let starts = 0;
      t.mock.method(AcpAgent, "start", async () => {
        const id = ++starts;
        const connection = new AbortController();
        let exit!: () => void;
        const exited = new Promise<void>((resolve) => (exit = resolve));
        // Keep the real closeSession and timeout guard, with no child process.
        return Object.assign(Object.create(AcpAgent.prototype), {
          capabilities: {
            loadSession: true,
            sessionCapabilities: { close: {} },
          },
          mcpProxy: new McpOauthProxy(),
          sessionOptions: new Map(),
          exited,
          connection: {
            signal: connection.signal,
            agent: {
              request(method: string) {
                calls.push(`${id} ${method}`);
                closing();
                return id === 1 ? request : Promise.resolve({});
              },
            },
          },
          async close() {
            calls.push(`${id} retire`);
            connection.abort();
            exit();
          },
          async choose() {
            return [];
          },
          async newSession() {
            calls.push(`${id} new`);
            return { sessionId: id === 1 ? "original" : "fresh" };
          },
          async loadSession(session: string) {
            calls.push(`${id} load ${session}`);
          },
          async prompt(session: string, blocks: { text: string }[]) {
            const handoff = blocks[0].text === HANDOFF_PROMPT;
            calls.push(`${id} ${handoff ? "handoff" : "prompt"} ${session}`);
            if (!handoff) prompts.push(blocks[0].text);
            return {
              text: handoff ? "saved context" : "answer",
              stopReason: "end_turn",
            };
          },
        });
      });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      try {
        await h.channel.push("first");
        await h.relay.idle();
        h.channel.sent.length = 0;
        if (automatic) h.clock.now += 7 * 3600000;
        await h.channel.push(automatic ? "discard" : "/new");
        await entered;
        await h.channel.push("/stop");
        if (outcome === "timeout") t.mock.timers.tick(5000);
        else reject(new Error("close failed"));
        await h.relay.idle();
        assert.equal(starts, 1);
        assert.equal(h.relay.liveAgents(), 0);
        assert.equal(
          h.store.activeSession("test", "42")?.session_id,
          "original",
        );
        assert.deepEqual(h.channel.texts(), ["Stopped."]);
        await h.channel.push("continue");
        await h.relay.idle();
        assert.deepEqual(calls, [
          "1 new",
          "1 prompt original",
          "1 handoff original",
          "1 session/close",
          "1 retire",
          "2 load original",
          ...(automatic
            ? [
                "2 handoff original",
                "2 session/close",
                "2 new",
                "2 prompt fresh",
              ]
            : ["2 prompt original"]),
        ]);
        assert.equal(prompts.length, 2);
        assert.match(prompts[1], /\ncontinue$/);
        assert.doesNotMatch(prompts[1], /discard/);
        if (automatic)
          assert.match(prompts[1], /^Handoff summary[^]*\nsaved context\n/);
      } finally {
        await h.close();
      }
    }));

test("/stop during irreversible close preserves a non-loadable session's summary", (t) =>
  stoppedClose(t, false));
test("/stop during close preserves the summary when advertised load fails", (t) =>
  stoppedClose(t, true));

function stoppedClose(t: TestContext, canLoad: boolean) {
  return withDir("fio-stop-close-", async (dir) => {
    const h = await harness(dir, fakeBot(dir), { env: {} });
    let closing!: () => void;
    const entered = new Promise<void>((resolve) => (closing = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const prompts: string[] = [];
    let sessions = 0;
    const loads: string[] = [];
    t.mock.method(AcpAgent, "start", async () => ({
      alive: true,
      exited: new Promise(() => {}),
      capabilities: {},
      canLoad,
      async loadSession(id: string) {
        loads.push(id);
        throw new Error("Agent resource not found.");
      },
      mcpProxy: new McpOauthProxy(),
      async close() {},
      async choose() {
        return [];
      },
      async newSession() {
        return { sessionId: String(++sessions) };
      },
      async closeSession() {
        closing();
        await gate;
      },
      async prompt(_id: string, blocks: { text: string }[]) {
        const text = blocks[0].text;
        if (text !== HANDOFF_PROMPT) prompts.push(text);
        return {
          text: text === HANDOFF_PROMPT ? "recover me" : "reply",
          stopReason: "end_turn",
        };
      },
    }));
    try {
      await h.channel.push("first");
      await h.relay.idle();
      h.channel.sent.length = 0;
      h.store.saveHandoff("test", "42", "old", "old.md", "stale", h.clock.now);
      await h.channel.push("/new");
      await entered;
      const ready = h.store.latestHandoff("test", "42", 0)?.text;
      await h.channel.push("/stop");
      release();
      await h.relay.idle();
      assert.equal(sessions, 1);
      assert.equal(h.store.activeSession("test", "42")?.session_id, "1");
      assert.deepEqual(h.channel.texts(), ["Stopped."]);
      await h.channel.push("continue");
      await h.relay.idle();
      await h.channel.push("again");
      await h.relay.idle();
      assert.deepEqual(loads, canLoad ? ["1"] : []);
      assert.equal(sessions, 2);
      assert.equal(prompts.length, 3);
      assert.match(
        prompts[1],
        /^Handoff summary[^]*\nrecover me\n[^]*\ncontinue$/,
      );
      assert.doesNotMatch(prompts[2], /recover me/);
      assert.equal(ready, "recover me");
    } finally {
      release();
      await h.close();
    }
  });
}

for (const phase of ["new", "load", "handoff load"] as const)
  for (const action of ["/stop", "timeout"] as const)
    test(`${action} closes a stalled interactive ACP ${phase} without fallback or replay`, (t) =>
      withDir("fio-stalled-open-", async (dir) => {
        const h = await harness(dir, fakeBot(dir), { env: {} });
        const original =
          phase === "new"
            ? undefined
            : h.store.startSession("test", "42", "original", h.clock.now);
        if (phase === "handoff load") h.clock.now += 7 * 3600000;
        const calls: string[] = [];
        const prompts: string[] = [];
        let entered!: () => void;
        const pending = new Promise<void>((resolve) => (entered = resolve));
        const connection = new AbortController();
        let exit!: () => void;
        const exited = new Promise<void>((resolve) => (exit = resolve));
        const close = t.mock.fn(async () => {
          connection.abort();
          exit();
        });
        // Keep the real ACP open and guard logic. Like the SDK, the fake
        // transport rejects its outstanding request only on disconnect.
        const start = t.mock.method(
          AcpAgent,
          "start",
          async (options: unknown) => {
            if (connection.signal.aborted)
              return {
                alive: true,
                exited: new Promise(() => {}),
                capabilities: {},
                canLoad: true,
                mcpProxy: new McpOauthProxy(),
                async close() {},
                async choose() {
                  return [];
                },
                async loadSession() {},
                async newSession() {
                  return { sessionId: "fresh" };
                },
                async prompt(_id: string, blocks: { text: string }[]) {
                  prompts.push(blocks[0].text);
                  return { text: "reply", stopReason: "end_turn" };
                },
              };
            return Object.assign(Object.create(AcpAgent.prototype), {
              options,
              exited,
              close,
              capabilities: { loadSession: true },
              mcpProxy: new McpOauthProxy(),
              connection: {
                signal: connection.signal,
                agent: {
                  request(method: string) {
                    calls.push(method);
                    entered();
                    return new Promise((_, reject) => {
                      connection.signal.addEventListener(
                        "abort",
                        () => reject(new Error("disconnected")),
                        { once: true },
                      );
                    });
                  },
                },
              },
            });
          },
        );
        t.mock.timers.enable({ apis: ["setTimeout"] });
        try {
          await h.channel.push("discard");
          await pending;
          if (action === "/stop") {
            await h.channel.push("queued");
            await h.channel.push("/stop");
          } else t.mock.timers.tick(120_000);
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(close.mock.callCount(), 1);
          await h.relay.idle();
          assert.equal(h.relay.liveAgents(), 0);
          assert.equal(start.mock.callCount(), 1);
          assert.deepEqual(calls, [
            phase === "new" ? "session/new" : "session/load",
          ]);
          assert.equal(h.store.activeSession("test", "42")?.id, original?.id);
          if (action === "/stop")
            assert.deepEqual(h.channel.texts(), ["Stopped."]);
          else assert.match(h.channel.texts()[0], /not retried/);
          h.clock.now -= phase === "handoff load" ? 7 * 3600000 : 0;
          await h.channel.push("continue");
          await h.relay.idle();
          assert.equal(prompts.length, 1);
          assert.match(prompts[0], /\ncontinue$/);
          assert.doesNotMatch(prompts[0], /discard|queued/);
        } finally {
          await h.close();
        }
      }));

test("closeAgents during an active rotation handoff keeps the binding and starts no replacement", (t) =>
  withDir("fio-oauth-handoff-", async (dir) => {
    const { servers } = setup(dir);
    const h = await harness(dir, fakeBot(dir, { mcpServers: servers }), {
      env: {},
    });
    const row = h.store.startSession("test", "42", "original", h.clock.now);
    h.clock.now += 7 * 3600000;
    let entered!: () => void;
    const handoff = new Promise<void>((resolve) => (entered = resolve));
    const register = t.mock.fn(async () => ({
      name: "executor",
      type: "http",
      url: "http://127.0.0.1/mcp",
      headers: [],
    }));
    const newSession = t.mock.fn(async () => ({ sessionId: "replacement" }));
    const start = t.mock.method(AcpAgent, "start", async () => {
      let close!: () => void;
      const exited = new Promise<void>((resolve) => (close = resolve));
      return {
        alive: true,
        exited,
        close,
        canLoad: true,
        capabilities: { mcpCapabilities: { http: true } },
        mcpProxy: { reset() {}, register },
        loadSession: async () => {},
        newSession,
        choose: async () => [],
        async prompt(id: string, blocks: { text: string }[]) {
          if (id === row.session_id && blocks[0].text === HANDOFF_PROMPT) {
            entered();
            await exited;
            throw new AgentExited("closed during handoff");
          }
          return { text: "unexpected", stopReason: "end_turn" };
        },
      };
    });
    try {
      await h.channel.push("rotate");
      assert.equal(
        await Promise.race([
          handoff.then(() => true),
          h.relay.idle().then(() => false),
        ]),
        true,
        "expected an active handoff",
      );
      assert.equal(register.mock.callCount(), 1);
      await h.relay.closeAgents();
      await h.relay.idle();
      assert.equal(start.mock.callCount(), 1);
      assert.equal(register.mock.callCount(), 1);
      assert.equal(newSession.mock.callCount(), 0);
      assert.equal(h.relay.liveAgents(), 0);
      assert.equal(h.store.activeSession("test", "42")?.id, row.id);
    } finally {
      await h.close();
    }
  }));

test("ACP disconnect revokes a live MCP endpoint before the child exits", (t) =>
  withDir("fio-oauth-abort-", async (dir) => {
    const acp = await AcpAgent.start({
      ...fakeBot(dir).agent,
      args: ["--import", TSX, agent],
      log: { info() {}, warn() {}, error() {} },
      onPermission: async () => {
        throw new Error("unexpected permission");
      },
    });
    try {
      const { request, calls } = await openProxy(
        t,
        dir,
        (_req, res) => res.end("ok"),
        acp.mcpProxy,
      );
      assert.equal(await (await request()).text(), "ok");
      acp["connection"].close();
      assert.equal(acp.alive, false);
      assert.equal(acp["child"].exitCode, null);
      await assert.rejects(request());
      assert.equal(calls.length, 1);
    } finally {
      await acp.close();
    }
  }));

test("a running cron task picks up rotation between tools/list and tools/call", (t) =>
  withDir("fio-oauth-cron-", async (dir) => {
    const { ref, credential, servers } = setup(dir);
    const probes: string[] = [];
    const { origin } = await mockUpstream(t, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      const list = message.method === "tools/list";
      const token = list ? credential.access : "synthetic-after";
      const valid = req.headers.authorization === "Bearer " + token;
      probes.push(message.method + (valid ? " accepted" : " stale"));
      if (!valid) return res.writeHead(401).end();
      if (list) {
        refreshSecret(
          dir,
          ref,
          readSecret(dir, ref)!,
          JSON.stringify({
            ...credential,
            access: "synthetic-after",
            refresh: "synthetic-rotated",
          }),
        );
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            list
              ? answer(message)
              : { jsonrpc: "2.0", id: message.id, result: { content: [] } },
          ),
        );
    });
    const bot = fakeBot(
      dir,
      { mcpServers: servers },
      { FAKE_ORIGIN: origin, FAKE_RESOURCE: resource },
    );
    bot.agent.args = ["--import", TSX, agent];
    const h = await harness(dir, bot, { env: {} });
    try {
      const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
      const { id } = createSchedule(
        h.store,
        scope,
        "remember cobalt",
        { cron: "* * * * *" },
        h.clock.now,
        {},
      );
      h.clock.now += 60_000;
      await h.relay.tick();
      await h.relay.idle();
      assert.deepEqual(probes, ["tools/list accepted", "tools/call accepted"]);
      assert.deepEqual(h.channel.texts(), ["first ok"]);
      assert.equal(scheduleHistory(h.store, scope, id)[0].state, "succeeded");
      assert.deepEqual(
        readAgentLog(dir).map((e) => e.method),
        ["session/new", "session/prompt"],
      );
    } finally {
      await h.close();
    }
  }));

test("cancelled turns cannot dispatch a late call until the next prompt", (t) =>
  withDir("fio-mcp-pause-", async (dir) => {
    const { proxy, request, calls, headers } = await openProxy(
      t,
      dir,
      (_req, res) => res.end("ok"),
    );
    const call = () =>
      request({
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ method: "tools/call", id: 1 }),
      });
    proxy.cancel();
    assert.equal((await call()).status, 403);
    assert.equal(calls.length, 0);
    proxy.resume();
    assert.equal(await (await call()).text(), "ok");
    assert.equal(calls.length, 1);
  }));

test("proxy requests identity encoding and rejects unexpected compressed responses", (t) =>
  withDir("fio-mcp-encoding-", async (dir) => {
    let encoding: string | string[] | undefined;
    const { request, calls } = await openProxy(t, dir, (req, res) => {
      encoding = req.headers["accept-encoding"];
      res.writeHead(200, { "content-encoding": "gzip" }).end("not plain JSON");
    });
    const reply = await request();
    assert.equal(reply.status, 502);
    assert.equal(await reply.text(), "");
    assert.equal(encoding, "identity");
    assert.equal(calls.length, 1);
  }));
