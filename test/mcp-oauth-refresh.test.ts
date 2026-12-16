import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { createServer, ServerResponse, type IncomingMessage } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Readable } from "node:stream";
import { AcpAgent } from "../src/agents/acp.js";
import { checkMcpServers } from "../src/agents/mcp-health.js";
import { McpOauthProxy } from "../src/agents/mcp-proxy.js";
import type { McpServerConfig } from "../src/config.js";
import {
  ensureMcpOauthAccess,
  type McpOauthCredential,
} from "../src/mcp-oauth.js";
import {
  readSecret,
  newRef,
  refreshSecret,
  saveSecrets,
} from "../src/secrets.js";
import { fakeBot, harness, withDir } from "./helpers.js";

const MIN = 60_000;
const grant = {
  access: { kind: "connection", id: "demo" },
  organization: { id: "org" },
  mode: "native",
};
function credential(host: string, expires: number) {
  const resource = `https://${host}/mcp?connection=demo`;
  return {
    type: "oauth" as const,
    executorUrl: resource,
    resource,
    clientId: "client",
    issuer: `https://login.${host}`,
    tokenEndpoint: `https://login.${host}/token`,
    access: "access",
    refresh: "refresh",
    expires,
    connectionId: "demo",
    mode: "native",
    organizationId: "org",
    grantBinding: "grant-" + host,
  };
}
function server(ref: string, name = "executor"): McpServerConfig {
  return {
    type: "http",
    name,
    url: "https://mcp.executor.sh/mcp",
    bearerEnv: ref,
    headersEnv: {},
  };
}
// Fake Executor: every POST rotates both tokens, whoami returns the grant.
function executor(ttl = 3600) {
  const posts: string[] = [];
  let n = 0;
  let gate: Promise<unknown> | undefined;
  let fail: Error | undefined;
  let status = 200;
  let who: unknown = grant;
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const { host, pathname } = new URL(String(url));
    if (init.method === "POST") {
      posts.push(host);
      await gate;
      if (fail) throw fail;
      if (status !== 200) return new Response(null, { status });
      n++;
      return Response.json({
        access_token: `fresh-${n}`,
        refresh_token: `refresh-${n}`,
        expires_in: ttl,
      });
    }
    assert.equal(pathname, "/mcp/whoami");
    return Response.json(who);
  };
  return {
    posts,
    options: {
      fetchImpl,
      lookupHost: async () => [{ address: "93.184.216.34" }],
      delay: async () => {},
    },
    hold() {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
    failWith(error?: Error) {
      fail = error;
    },
    deny() {
      status = 400;
    },
    changeGrant() {
      who = { ...grant, organization: { id: "other-org" } };
    },
  };
}
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };
}
const stored = (dir: string, ref: string) =>
  JSON.parse(readSecret(dir, ref)!) as ReturnType<typeof credential>;

test("read-only MCP health checks use live credentials but do not rotate expired ones", () =>
  withDir("fio-oauth-readonly-", async (dir) => {
    const fake = executor();
    const expired = newRef("oauth", "one");
    const live = newRef("oauth", "one");
    const now = Date.now();
    const old = credential("expired.example", now - MIN);
    saveSecrets(
      dir,
      new Map([
        [expired, JSON.stringify(old)],
        [live, JSON.stringify(credential("live.example", now + MIN))],
      ]),
    );
    const headers: (string | null)[] = [];
    const checks = await checkMcpServers(
      [server(expired, "expired"), server(live, "live")],
      {
        botName: "one",
        dataDir: dir,
        env: {},
        readOnly: true,
        oauth: fake.options,
        fetch: async (_, init) => {
          headers.push(new Headers(init?.headers).get("Authorization"));
          return new Response(null, { status: 401 });
        },
      },
    );
    assert.deepEqual(
      checks.map(({ health }) => health.state),
      ["signin", "unauthorized"],
    );
    assert.deepEqual(headers, ["Bearer access"]);
    assert.deepEqual(fake.posts, []);
    assert.deepEqual(stored(dir, expired), old);
  }));

test("background refresh runs 5 minutes before expiry and stops on lifecycle stop", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("a.example", 10 * MIN))]]),
    );
    const fake = executor();
    const lines: string[] = [];
    const refresh = startMcpOauthRefresh([server(ref)], dir, {
      ...fake.options,
      log: (line) => lines.push(line),
    });
    await advance(5 * MIN - 1);
    assert.deepEqual(fake.posts, []);
    await advance(1);
    assert.deepEqual(fake.posts, ["login.a.example"]);
    assert.equal(stored(dir, ref).access, "fresh-1");
    assert.equal(stored(dir, ref).expires, 5 * MIN + 60 * MIN);
    await advance(55 * MIN);
    assert.equal(fake.posts.length, 2);
    assert.equal(stored(dir, ref).refresh, "refresh-2");
    refresh.stop();
    refresh.stop();
    await advance(24 * 60 * MIN);
    assert.equal(fake.posts.length, 2);
    assert.deepEqual(lines, []);
  }));

test("a task joins the in-flight background refresh; reload does not duplicate timers", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { runtimeServers, startMcpOauthRefresh } =
      await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("b.example", 10 * MIN))]]),
    );
    const fake = executor();
    const first = startMcpOauthRefresh([server(ref)], dir, fake.options);
    // Reload: the old relay stops and a new one starts for the same bot.
    first.stop();
    const second = startMcpOauthRefresh([server(ref)], dir, fake.options);
    const release = fake.hold();
    await advance(5 * MIN);
    assert.equal(fake.posts.length, 1);
    const task = runtimeServers(
      [server(ref)],
      { mcpCapabilities: { http: true } },
      {},
      dir,
      fake.options,
    );
    await settle();
    release();
    const [spec] = await task;
    assert.deepEqual((spec as { headers: unknown }).headers, [
      { name: "Authorization", value: "Bearer fresh-1" },
    ]);
    await settle();
    assert.equal(fake.posts.length, 1);
    second.stop();
    await advance(24 * 60 * MIN);
    assert.equal(fake.posts.length, 1);
  }));

test("short TTLs do not loop and only configured OAuth credentials refresh", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
    const advance = clock(t);
    const used = newRef("oauth", "one");
    const unused = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([
        [used, JSON.stringify(credential("c.example", 2 * MIN))],
        [unused, JSON.stringify(credential("d.example", 2 * MIN))],
      ]),
    );
    const fake = executor(60);
    const refresh = startMcpOauthRefresh(
      [
        server(used),
        { type: "stdio", name: "local", command: "true", args: [], env: {} },
      ],
      dir,
      fake.options,
    );
    await advance(0);
    assert.deepEqual(fake.posts, ["login.c.example"]);
    await advance(29_999);
    assert.deepEqual(fake.posts, ["login.c.example"]);
    await advance(1);
    assert.equal(stored(dir, used).access, "fresh-2");
    await advance(30_000);
    assert.equal(stored(dir, used).access, "fresh-3");
    refresh.stop();
    await advance(24 * 60 * MIN);
    assert.deepEqual(fake.posts, Array(3).fill("login.c.example"));
    assert.equal(stored(dir, unused).access, "access");
  }));

test("a failed background POST logs a sanitized diagnostic, is never replayed, and tasks fail closed", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { runtimeServers, startMcpOauthRefresh, McpCredentialError } =
      await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("e.example", 10 * MIN))]]),
    );
    const fake = executor();
    fake.failWith(new Error("secret-socket-detail"));
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const refresh = startMcpOauthRefresh([server(ref)], dir, {
      ...fake.options,
      log,
    });
    const task = () =>
      runtimeServers(
        [server(ref)],
        { mcpCapabilities: { http: true } },
        {},
        dir,
        { ...fake.options, log },
      );
    const release = fake.hold();
    await advance(5 * MIN);
    const joined = task();
    release();
    assert.deepEqual(await joined, await task());
    assert.equal(fake.posts.length, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0]!,
      /^MCP OAuth refresh: stage=token category=network duration=\d+ms\.$/,
    );
    // The unexpired access token still serves tasks.
    const [spec] = await task();
    assert.deepEqual((spec as { headers: unknown }).headers, [
      { name: "Authorization", value: "Bearer access" },
    ]);
    await advance(5 * MIN - 10_000);
    fake.failWith(undefined);
    await assert.rejects(task(), McpCredentialError);
    assert.match(lines[1]!, /stage=token category=ambiguous duration=\d+ms\.$/);
    assert.equal(fake.posts.length, 1);
    assert.ok(!lines.join().includes("secret"));
    assert.equal(stored(dir, ref).refresh, "refresh");
    refresh.stop();
  }));

const task = (dir: string, ref: string, options: object) =>
  import("../src/agents/mcp.js").then(({ runtimeServers }) =>
    runtimeServers(
      [server(ref)],
      { mcpCapabilities: { http: true } },
      {},
      dir,
      options,
    ),
  );

for (const [label, host, fail] of [
  ["denial", "g.example", "deny"],
  ["grant mismatch", "h.example", "changeGrant"],
] as const)
  test(`a ${label} during preventive refresh blocks the still-valid access token`, (t) =>
    withDir("fio-oauth-bg-", async (dir) => {
      const { startMcpOauthRefresh, McpCredentialError } =
        await import("../src/agents/mcp.js");
      const advance = clock(t);
      const ref = newRef("oauth", "one");
      saveSecrets(
        dir,
        new Map([[ref, JSON.stringify(credential(host, 10 * MIN))]]),
      );
      const fake = executor();
      fake[fail]();
      const lines: string[] = [];
      const refresh = startMcpOauthRefresh([server(ref)], dir, {
        ...fake.options,
        log: (line) => lines.push(line),
      });
      await advance(5 * MIN);
      assert.equal(fake.posts.length, 1);
      assert.equal(lines.length, 1);
      // Five minutes are left, but the grant is no longer trusted.
      await assert.rejects(task(dir, ref, fake.options), McpCredentialError);
      assert.equal(fake.posts.length, 1);
      assert.equal(stored(dir, ref).refresh, "refresh");
      refresh.stop();
    }));

function directAccess(host: string) {
  const fake = executor();
  let stored: McpOauthCredential = credential(host, 5 * MIN);
  const input = {
    ...fake.options,
    resource: stored.executorUrl,
    now: 0,
    read: () => ({ ...stored }),
    write(next: McpOauthCredential) {
      stored = next;
    },
  };
  return {
    fake,
    input,
    refresh: () => ensureMcpOauthAccess({ ...input, refreshBefore: 5 * MIN }),
  };
}

for (const outcome of [
  "deny",
  "changeGrant",
  "rotate",
  "replace",
  "expire",
] as const)
  test(`direct access rechecks storage after DNS: ${outcome}`, async () => {
    const { fake, input, refresh } = directAccess(
      `direct-${outcome.toLowerCase()}.example`,
    );
    const access = ensureMcpOauthAccess({
      ...input,
      async lookupHost() {
        if (outcome === "replace")
          input.write({ ...input.read(), clientId: "other" });
        else if (outcome === "expire")
          input.write({ ...input.read(), expires: 0 });
        else if (outcome === "rotate") await refresh();
        else {
          fake[outcome]();
          await assert.rejects(refresh(), {
            category: outcome === "deny" ? "denied" : "mismatch",
          });
        }
        return fake.options.lookupHost();
      },
    });
    if (outcome === "rotate") assert.equal(await access, "fresh-1");
    else
      await assert.rejects(access, {
        category:
          outcome === "deny" || outcome === "changeGrant" ? "denied" : "stale",
      });
    assert.equal(
      fake.posts.length,
      outcome === "replace" || outcome === "expire" ? 0 : 1,
    );
  });

test("direct access refuses a joined rotation missing from its own storage", async () => {
  const { fake, input, refresh } = directAccess("unpersisted.example");
  const old = input.read();
  const rotating = refresh();
  const joined = ensureMcpOauthAccess({ ...input, read: () => old });
  await assert.rejects(joined, { category: "stale" });
  assert.equal(await rotating, "fresh-1");
  assert.equal(fake.posts.length, 1);
});

for (const outcome of ["usable", "replaced", "expiring"] as const)
  test(`direct access joins a transient preventive failure during DNS: ${outcome}`, async () => {
    const { fake, input, refresh } = directAccess(`late-${outcome}.example`);
    fake.failWith(new Error("offline"));
    const release = fake.hold();
    let failed!: Promise<void>;
    const late = ensureMcpOauthAccess({
      ...input,
      async lookupHost() {
        failed = assert.rejects(refresh(), { category: "network" });
        return fake.options.lookupHost();
      },
    });
    // Both callers reach the same pending POST before it fails.
    await new Promise((resolve) => setImmediate(resolve));
    const early = ensureMcpOauthAccess(input);
    if (outcome === "replaced")
      input.write({ ...input.read(), grantBinding: "other" });
    if (outcome === "expiring")
      input.write({ ...input.read(), expires: 10_000 });
    release();
    const results = await Promise.allSettled([early, late]);
    await failed;
    for (const result of results) {
      if (outcome === "usable")
        assert.deepEqual(result, { status: "fulfilled", value: "access" });
      else assert.equal(result.status, "rejected");
    }
    if (outcome === "usable")
      await assert.rejects(refresh(), { category: "ambiguous" });
    assert.equal(fake.posts.length, 1);
  });

for (const outcome of [
  "deny",
  "changeGrant",
  "rotate",
  "replaceAfterAccess",
  "pendingWhoami",
  "pendingMismatch",
  "pendingAfterAccess",
] as const)
  test(`MCP dispatch revalidates the grant after DNS: ${outcome}`, (t) =>
    withDir("fio-oauth-dispatch-", async (dir) => {
      const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
      const advance = clock(t);
      const host = outcome.toLowerCase() + ".example";
      const ref = newRef("oauth", "one");
      const initial = credential(host, 10 * MIN);
      saveSecrets(dir, new Map([[ref, JSON.stringify(initial)]]));
      const fake = executor();
      if (outcome === "deny" || outcome === "changeGrant") fake[outcome]();
      if (outcome === "pendingMismatch") fake.changeGrant();
      const afterAccess =
        outcome === "replaceAfterAccess" || outcome === "pendingAfterAccess";
      const pending = outcome.startsWith("pending");
      let entered!: () => void;
      const verifying = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const verified = new Promise<void>((resolve) => (release = resolve));
      if (pending) {
        const respond = fake.options.fetchImpl;
        fake.options.fetchImpl = async (url, init) => {
          if (new URL(String(url)).pathname === "/mcp/whoami") {
            entered();
            await verified;
          }
          return respond(url, init);
        };
      }
      const refresh = startMcpOauthRefresh([server(ref)], dir, fake.options);
      t.after(() => refresh.stop());
      async function startRefresh() {
        if (!pending) return advance(5 * MIN);
        t.mock.timers.tick(5 * MIN);
        await verifying;
      }

      // Exercise the real forwarding path without listening or sending.
      const proxy = new McpOauthProxy();
      proxy["server"] = createServer();
      proxy["host"] = "127.0.0.1:1234";
      t.after(() => proxy.close());
      const sent: string[] = [];
      const transport = t.mock.method(
        https,
        "request",
        (_url: URL, options: https.RequestOptions) => {
          sent.push(
            new Headers(options.headers as Record<string, string>).get(
              "authorization",
            )!,
          );
          throw new Error("stop at dispatch");
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        transport.mock.restore();
        syncBuiltinESMExports();
      });
      let lookups = 0;
      const [spec] = await task(dir, ref, {
        ...fake.options,
        proxy,
        async lookupHost() {
          // Setup, connection pinning, then the access check with the old generation.
          if (++lookups === 3 && !afterAccess) await startRefresh();
          return fake.options.lookupHost();
        },
      });
      assert.ok("type" in spec && spec.type === "http");
      if (afterAccess) {
        const route = proxy["routes"].get(spec.headers[0].value)!;
        const prepareAccess = route.prepareAccess;
        route.prepareAccess = async (signal) => {
          const result = await prepareAccess(signal);
          if (outcome === "pendingAfterAccess") await startRefresh();
          else
            refreshSecret(
              dir,
              ref,
              JSON.stringify(initial),
              JSON.stringify({ ...initial, grantBinding: "another" }),
            );
          return result;
        };
      }
      const req = Readable.from(["{}"]) as IncomingMessage;
      req.method = "POST";
      req.url = "/mcp";
      req.headers = {
        host: new URL(spec.url).host,
        "content-type": "application/json",
        [spec.headers[0].name]: spec.headers[0].value,
      };
      const forwarding = proxy["forward"](req, new ServerResponse(req));
      if (pending) {
        // The issuer has rotated, but the old generation is still on disk.
        await verifying;
        await new Promise((resolve) => setImmediate(resolve));
        const early = [...sent];
        release();
        await settle();
        assert.deepEqual(early, []);
      }
      await forwarding;
      assert.deepEqual(
        fake.posts,
        outcome === "replaceAfterAccess" ? [] : ["login." + host],
      );
      assert.equal(
        stored(dir, ref).access,
        ["rotate", "pendingWhoami", "pendingAfterAccess"].includes(outcome)
          ? "fresh-1"
          : initial.access,
      );
      assert.deepEqual(
        sent,
        outcome === "rotate" || outcome === "pendingWhoami"
          ? ["Bearer fresh-1"]
          : [],
      );
    }));

test("refreshes are not shared across identity or token generation; stale identity is not written", async () => {
  const fake = executor();
  const base = credential("i.example", 0);
  const release = fake.hold();
  const writes: unknown[] = [];
  let store = base;
  const run = (read: () => typeof base) =>
    ensureMcpOauthAccess({
      ...fake.options,
      resource: base.executorUrl,
      read,
      write: (v) => void writes.push(v),
    });
  const a = run(() => store);
  const b = run(() => ({ ...base, organizationId: "org-b" }));
  const c = run(() => ({ ...base, mode: "model" }));
  const d = run(() => ({ ...base, refresh: "refresh-d" }));
  await settle();
  // Same grantBinding and resource, but each identity posts on its own.
  assert.equal(fake.posts.length, 4);
  store = { ...base, organizationId: "org-changed" };
  release();
  const [ra, rb, rc, rd] = await Promise.allSettled([a, b, c, d]);
  assert.equal(ra.status, "rejected");
  assert.equal(
    (ra as PromiseRejectedResult).reason.diagnostic?.category,
    "stale",
  );
  assert.equal(rb.status, "rejected");
  assert.equal(rc.status, "rejected");
  assert.equal(rd.status, "fulfilled");
  assert.equal(writes.length, 1);
});

test("logs omit the server name and diagnose unreadable OAuth secrets", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { startMcpOauthRefresh, runtimeServers, McpCredentialError } =
      await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(dir, new Map([[ref, "{not json secret-body"]]));
    const fake = executor();
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const named = server(ref, "evil\nname secret");
    const refresh = startMcpOauthRefresh([named], dir, {
      ...fake.options,
      log,
    });
    await advance(0);
    await assert.rejects(
      runtimeServers([named], { mcpCapabilities: { http: true } }, {}, dir, {
        ...fake.options,
        log,
      }),
      McpCredentialError,
    );
    assert.deepEqual(lines, [
      "MCP OAuth refresh: stage=read category=unreadable duration=0ms.",
      "MCP OAuth refresh: stage=read category=unreadable duration=0ms.",
    ]);
    assert.deepEqual(fake.posts, []);
    refresh.stop();
  }));

for (const phase of [
  "token DNS",
  "inline",
  "background",
  "warm",
  "cleanup failure",
])
  test(`relay shutdown drains only dispatched OAuth exchanges: ${phase}`, (t) =>
    withDir("fio-oauth-stop-", async (dir) => {
      const ref = newRef("oauth", "test");
      const initial = credential(
        "shutdown.example",
        phase === "background" ? 0 : Date.now() + 60 * MIN,
      );
      saveSecrets(dir, new Map([[ref, JSON.stringify(initial)]]));
      const requests: string[] = [];
      let entered!: () => void, release!: () => void;
      const pending = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const lookup = t.mock.method(dns, "lookup", async (host: string) => {
        if (phase === "token DNS" && host === "login.shutdown.example.") {
          entered();
          await gate;
        }
        return [{ address: "93.184.216.34" }];
      });
      const transport = t.mock.method(
        https,
        "request",
        (
          url: URL,
          _options: unknown,
          respond: (res: IncomingMessage) => void,
        ) => {
          requests.push(url.pathname);
          const reply = (data: unknown) =>
            respond(
              Object.assign(
                Readable.from([Buffer.from(JSON.stringify(data))]),
                { statusCode: 200, headers: {} },
              ) as IncomingMessage,
            );
          if (url.pathname === "/token")
            reply({ access_token: "next", refresh_token: "rotated" });
          else {
            entered();
            void gate.then(() => reply(grant));
          }
          return new PassThrough();
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        lookup.mock.restore();
        transport.mock.restore();
        syncBuiltinESMExports();
      });
      const proxy = new McpOauthProxy();
      proxy["server"] = createServer();
      proxy["host"] = "127.0.0.1:1234";
      t.mock.method(AcpAgent, "start", async () => ({
        alive: true,
        exited: new Promise(() => {}),
        capabilities: { mcpCapabilities: { http: true } },
        mcpProxy: proxy,
        newSession: async () => ({ sessionId: "test" }),
        choose: async () => [],
        configs: () => [],
        close: async () => proxy.close(),
      }));
      const h = await harness(
        dir,
        fakeBot(dir, { mcpServers: [server(ref)] }),
        { env: {} },
      );
      if (phase === "warm" || phase === "cleanup failure") {
        await h.channel.push("/model");
        await h.relay.idle();
      }
      if (phase !== "background")
        refreshSecret(
          dir,
          ref,
          JSON.stringify(initial),
          JSON.stringify({ ...initial, expires: 0 }),
        );
      let cancelled: Promise<void> | undefined;
      if (phase === "warm" || phase === "cleanup failure") {
        const [route] = proxy["routes"].values();
        const controller = new AbortController();
        proxy["active"].add(controller);
        cancelled = assert.rejects(route.prepareAccess(controller.signal), {
          name: "AbortError",
        });
      } else if (phase !== "background") await h.channel.push("/model");
      await pending;
      const other = directAccess("other-bot.example");
      const unblock = other.fake.hold();
      const unrelated = other.refresh();
      await settle();
      assert.equal(other.fake.posts.length, 1);
      let stopped = false;
      const failed = phase === "cleanup failure";
      if (failed)
        t.mock.method(h.channel, "stop", async () => {
          throw new Error("cleanup failed");
        });
      const stop = h.relay.stop();
      const closing = (
        failed ? assert.rejects(stop, /cleanup failed/) : stop
      ).then(() => {
        stopped = true;
      });
      try {
        await h.relay.idle();
        await cancelled;
        await settle();
        assert.equal(stopped, phase === "token DNS");
        release();
        await settle();
        assert.ok(stopped);
        assert.deepEqual(
          requests,
          phase === "token DNS" ? [] : ["/token", "/mcp/whoami"],
        );
        assert.equal(
          stored(dir, ref).refresh,
          phase === "token DNS" ? "refresh" : "rotated",
        );
      } finally {
        release();
        unblock();
        await Promise.all([closing, unrelated]);
        h.store.close();
        proxy.close();
      }
    }));

test("stop cancels a pending pre-POST retry; a sent rotation still verifies and persists", (t) =>
  withDir("fio-oauth-bg-", async (dir) => {
    const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("j.example", 10 * MIN))]]),
    );
    const fake = executor();
    let lookups = 0;
    let wake!: () => void;
    const options = {
      ...fake.options,
      lookupHost: async () => {
        if (lookups++ === 0) throw new Error("EAI_AGAIN");
        return [{ address: "93.184.216.34" }];
      },
      delay: () => new Promise<void>((resolve) => (wake = resolve)),
    };
    const first = startMcpOauthRefresh([server(ref)], dir, options);
    await advance(5 * MIN);
    assert.equal(lookups, 1);
    // A task joins the waiting refresh; reload stops it before it posts.
    const joined = task(dir, ref, options);
    await settle();
    first.stop();
    wake();
    await settle();
    assert.deepEqual(fake.posts, []);
    const [spec] = await joined;
    assert.deepEqual((spec as { headers: unknown }).headers, [
      { name: "Authorization", value: "Bearer access" },
    ]);

    // Once the POST is sent, stopping must not discard the rotation.
    const second = startMcpOauthRefresh([server(ref)], dir, fake.options);
    const release = fake.hold();
    await advance(0);
    assert.equal(fake.posts.length, 1);
    second.stop();
    release();
    await settle();
    assert.equal(stored(dir, ref).refresh, "refresh-1");
    assert.equal(stored(dir, ref).access, "fresh-1");
    await advance(24 * 60 * MIN);
    assert.equal(fake.posts.length, 1);
  }));

test("runtime skips a denied OAuth grant only, without replay or swallowing a concurrent abort", () =>
  withDir("fio-oauth-runtime-", async (dir) => {
    const { runtimeServers } = await import("../src/agents/mcp.js");
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("runtime.example", 0))]]),
    );
    const fake = executor();
    fake.deny();
    const skipped: number[] = [];
    const options = {
      ...fake.options,
      onUnavailable: (index: number) => skipped.push(index),
    };
    const caps = { mcpCapabilities: { http: true } };
    const controller = new AbortController();
    const release = fake.hold();
    const pending = runtimeServers([server(ref)], caps, {}, dir, {
      ...options,
      signal: controller.signal,
    });
    await settle();
    controller.abort();
    try {
      await assert.rejects(pending, { name: "AbortError" });
    } finally {
      release();
    }
    assert.deepEqual(skipped, []);
    const local = { name: "local", command: "fixture", args: [], env: {} };
    for (const servers of [
      [server(ref), local],
      [local, server(ref)],
    ]) {
      const resolved = await runtimeServers(servers, caps, {}, dir, options);
      assert.deepEqual(resolved, [{ ...local, env: [] }]);
    }
    assert.deepEqual(skipped, [0, 1]);
    assert.deepEqual(fake.posts, ["login.runtime.example"]);
  }));

test("background refresh recovers after exhausting safe DNS retries without spinning", (t) =>
  withDir("fio-retry-", async (dir) => {
    const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("retry.example", 0))]]),
    );
    const fake = executor();
    let lookups = 0;
    const refresh = startMcpOauthRefresh([server(ref)], dir, {
      ...fake.options,
      async lookupHost() {
        if (++lookups <= 2) throw new Error("offline");
        return fake.options.lookupHost();
      },
    });
    t.after(() => refresh.stop());
    await advance(0);
    await advance(29_999);
    assert.equal(lookups, 2);
    assert.deepEqual(fake.posts, []);
    await advance(1);
    assert.equal(stored(dir, ref).access, "fresh-1");
    assert.deepEqual(fake.posts, ["login.retry.example"]);
  }));

test("refresh re-reads the saved generation after resource DNS before posting", () =>
  withDir("fio-reread-", async (dir) => {
    const ref = newRef("oauth", "one");
    const old = credential("reread.example", 0);
    saveSecrets(dir, new Map([[ref, JSON.stringify(old)]]));
    const fake = executor();
    const [spec] = await task(dir, ref, {
      ...fake.options,
      async lookupHost(host: string) {
        if (host === "reread.example")
          refreshSecret(
            dir,
            ref,
            JSON.stringify(old),
            JSON.stringify({
              ...old,
              access: "already-fresh",
              refresh: "already-rotated",
              expires: Date.now() + 60 * MIN,
            }),
          );
        return fake.options.lookupHost();
      },
    });
    assert.deepEqual(fake.posts, []);
    assert.deepEqual((spec as { headers: unknown }).headers, [
      { name: "Authorization", value: "Bearer already-fresh" },
    ]);
  }));

test("cancelling an inline refresh before dispatch leaves its generation usable", () =>
  withDir("fio-cancel-", async (dir) => {
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("cancel.example", 0))]]),
    );
    const fake = executor();
    const controller = new AbortController();
    await assert.rejects(
      task(dir, ref, {
        ...fake.options,
        signal: controller.signal,
        async lookupHost(host: string) {
          if (host === "login.cancel.example") controller.abort();
          return fake.options.lookupHost();
        },
      }),
      { name: "AbortError" },
    );
    await settle();
    assert.deepEqual(fake.posts, []);
    await task(dir, ref, fake.options);
    assert.equal(stored(dir, ref).access, "fresh-1");
    assert.equal(fake.posts.length, 1);
  }));

test("refresh cannot send a credential replaced during token endpoint DNS", () =>
  withDir("fio-change-", async (dir) => {
    const ref = newRef("oauth", "one");
    const old = credential("change.example", 0);
    saveSecrets(dir, new Map([[ref, JSON.stringify(old)]]));
    const fake = executor();
    await assert.rejects(
      task(dir, ref, {
        ...fake.options,
        async lookupHost(host: string) {
          if (host === "login.change.example")
            refreshSecret(
              dir,
              ref,
              JSON.stringify(old),
              JSON.stringify({ ...old, grantBinding: "another" }),
            );
          return fake.options.lookupHost();
        },
      }),
      /MCP credential/,
    );
    assert.deepEqual(fake.posts, []);
  }));

test("a lifetime just over the lead time cannot trigger rapid background exchanges", (t) =>
  withDir("fio-floor-", async (dir) => {
    const { startMcpOauthRefresh } = await import("../src/agents/mcp.js");
    const advance = clock(t);
    const ref = newRef("oauth", "one");
    saveSecrets(
      dir,
      new Map([[ref, JSON.stringify(credential("floor.example", 0))]]),
    );
    const fake = executor(300.001);
    const refresh = startMcpOauthRefresh([server(ref)], dir, fake.options);
    t.after(() => refresh.stop());
    await advance(0);
    await advance(30_000);
    assert.equal(fake.posts.length, 1);
    await advance(120_001);
    assert.equal(stored(dir, ref).access, "fresh-2");
  }));
