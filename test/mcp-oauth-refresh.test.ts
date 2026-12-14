import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { McpServerConfig } from "../src/config.js";
import { readSecret, newRef, saveSecrets } from "../src/secrets.js";
import { withDir } from "./helpers.js";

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
    await advance(24 * 60 * MIN);
    assert.deepEqual(fake.posts, ["login.c.example"]);
    assert.equal(stored(dir, unused).access, "access");
    refresh.stop();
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

test("refreshes are not shared across identity or token generation; stale identity is not written", async () => {
  const { ensureMcpOauthAccess } = await import("../src/mcp-oauth.js");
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
