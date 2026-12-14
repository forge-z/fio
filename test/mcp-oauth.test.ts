import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  beginMcpOauthLogin,
  completeOauthPaste,
  ensureMcpOauthAccess,
  executorOauthUrl,
  verifiedExecutorOauth,
  MCP_OAUTH_REDIRECT_URI,
  McpOauthError,
} from "../src/mcp-oauth.js";

const resource =
  "https://service.example/mcp?connection=alpha&elicitation_mode=model";
const audience = "https://service.example/mcp?connection=alpha";
const issuer = "https://auth.example";
const metadata = { resource: audience, authorization_servers: [issuer] };
const endpoints = {
  issuer,
  authorization_endpoint: issuer + "/authorize",
  token_endpoint: issuer + "/token",
  registration_endpoint: issuer + "/register",
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};
const grant = {
  access: { kind: "connection", id: "alpha" },
  organization: { id: "org" },
  mode: "model",
};
const tokens = {
  access_token: "test-access",
  refresh_token: "test-refresh",
  expires_in: 3600,
};
function fixture(...extra: unknown[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies: unknown[] = [
    metadata,
    endpoints,
    { client_id: "client" },
    ...extra,
  ];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  };
  const delays: number[] = [];
  const options = {
    resource,
    fetchImpl,
    lookupHost: async () => [{ address: "93.184.216.34" }],
    now: 100,
    delay: async (ms: number) => {
      delays.push(ms);
    },
  };
  return { calls, replies, options, delays };
}
async function start(f: ReturnType<typeof fixture>) {
  const { credential, url } = await beginMcpOauthLogin(f.options);
  const params = new URL(url).searchParams;
  const callback =
    MCP_OAUTH_REDIRECT_URI + "?code=test-code&state=" + params.get("state");
  return { credential, callback, params };
}

test("Executor validates and canonicalizes connection URLs", () => {
  assert.equal(
    executorOauthUrl(
      "https://SERVICE.example/mcp/?elicitation_mode=model&connection=alpha",
    ),
    resource,
  );
  for (const url of [
    "http://service.example/mcp",
    "https://guest@service.example/mcp",
    "https://service.example/other",
    resource + "#hidden",
    resource + "&token=secret",
    resource + "&connection=b",
    audience + "&elicitation_mode=browser",
    audience + "/bad",
  ])
    assert.equal(executorOauthUrl(url), undefined);
});

test("scoped PKCE sign-in, fresh access, serialized rotation and grant binding", async () => {
  const f = fixture(
    tokens,
    grant,
    { ...tokens, access_token: "rotated", refresh_token: "new-refresh" },
    grant,
  );
  const { credential, callback, params } = await start(f);
  assert.equal(params.get("resource"), audience);
  assert.equal(params.get("scope"), "mcp offline_access");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(params.get("redirect_uri"), MCP_OAUTH_REDIRECT_URI);
  assert.equal(
    JSON.parse(String(f.calls[2].init.body)).token_endpoint_auth_method,
    "none",
  );
  let current = await completeOauthPaste(
    credential,
    callback + "&iss=" + issuer,
    f.options,
  );
  assert.ok(verifiedExecutorOauth(current, resource));
  assert.ok(!current.pending);
  assert.ok(!verifiedExecutorOauth(current, audience));
  assert.ok(
    !verifiedExecutorOauth({ ...current, grantBinding: undefined }, resource),
  );
  const exchange = new URLSearchParams(String(f.calls[3].init.body));
  assert.equal(exchange.get("code"), "test-code");
  assert.equal(exchange.get("resource"), audience);
  assert.equal(
    createHash("sha256")
      .update(exchange.get("code_verifier")!)
      .digest("base64url"),
    params.get("code_challenge"),
  );
  const input = {
    ...f.options,
    read: () => current,
    write: (row: typeof current) => {
      current = row;
    },
  };
  assert.equal(await ensureMcpOauthAccess(input), "test-access");
  input.now = 3600100;
  assert.deepEqual(
    await Promise.all([
      ensureMcpOauthAccess(input),
      ensureMcpOauthAccess(input),
    ]),
    ["rotated", "rotated"],
  );
  assert.equal(current.refresh, "new-refresh");
  assert.equal(
    new URLSearchParams(String(f.calls[5].init.body)).get("refresh_token"),
    "test-refresh",
  );
  const who = resource.replace("/mcp", "/mcp/whoami");
  assert.deepEqual(
    f.calls.map((c) => c.url),
    [
      resource.replace("/mcp", "/.well-known/oauth-protected-resource/mcp"),
      issuer + "/.well-known/oauth-authorization-server",
      issuer + "/register",
      issuer + "/token",
      who,
      issuer + "/token",
      who,
    ],
  );
  for (const [index, { init }] of f.calls.entries()) {
    assert.equal(init.redirect, "error");
    assert.equal(
      new Headers(init.headers).get("authorization"),
      index === 4
        ? "Bearer test-access"
        : index === 6
          ? "Bearer rotated"
          : null,
    );
  }
});

test("reject unsafe discovery, mismatched audience or issuer and PKCE downgrade", async () => {
  for (const patch of [
    { issuer: "https://other.example" },
    { token_endpoint: "https://127.0.0.1/token" },
    { registration_endpoint: "http://auth.example/register" },
    { code_challenge_methods_supported: ["plain"] },
    { token_endpoint_auth_methods_supported: ["client_secret_post"] },
  ]) {
    const f = fixture();
    f.replies[1] = { ...endpoints, ...patch };
    await assert.rejects(beginMcpOauthLogin(f.options), McpOauthError);
    assert.equal(f.calls.length, 2);
  }
  const f = fixture();
  f.replies[0] = { ...metadata, resource: "https://service.example/mcp" };
  await assert.rejects(beginMcpOauthLogin(f.options), McpOauthError);
  assert.equal(f.calls.length, 1);
  await assert.rejects(
    beginMcpOauthLogin({
      ...f.options,
      lookupHost: async () => [{ address: "10.1.1.1" }],
    }),
    McpOauthError,
  );
  assert.equal(f.calls.length, 1);
});
test("reject invalid callback before exchange", async () => {
  const f = fixture();
  const { credential, callback } = await start(f);
  for (const text of [
    callback + "wrong",
    callback + "&state=x",
    callback + "&iss=https://other.example",
    callback.replace("127.0.0.1", "other.example"),
    callback + "&error=denied",
  ]) {
    await assert.rejects(
      completeOauthPaste(credential, text, f.options),
      McpOauthError,
    );
  }
  await assert.rejects(
    completeOauthPaste(credential, callback, { ...f.options, now: 1000000 }),
    McpOauthError,
  );
  assert.equal(f.calls.length, 3);
});
test("fail closed on unscoped, wrong connection, mode or organization and missing refresh", async () => {
  for (const bad of [
    { access: { kind: "all", id: "alpha" } },
    { access: { kind: "connection", id: "beta" } },
    { mode: "browser" },
    { mode: "automatic" },
    { organization: {} },
  ]) {
    const f = fixture(tokens, { ...grant, ...bad });
    const { credential, callback } = await start(f);
    await assert.rejects(
      completeOauthPaste(credential, callback, f.options),
      McpOauthError,
    );
  }
  const f = fixture({ access_token: "secret" }, grant);
  const { credential, callback } = await start(f);
  await assert.rejects(
    completeOauthPaste(credential, callback, f.options),
    McpOauthError,
  );
});
test("do not persist changed organization on refresh or leak provider errors", async () => {
  const f = fixture(
    tokens,
    grant,
    tokens,
    { ...grant, organization: { id: "different" } },
    new Error("secret"),
  );
  const { credential, callback } = await start(f);
  const current = await completeOauthPaste(credential, callback, f.options);
  let writes = 0;
  const input = {
    ...f.options,
    now: 4000000,
    read: () => current,
    write: () => {
      writes++;
    },
  };
  await assert.rejects(ensureMcpOauthAccess(input), McpOauthError);
  await assert.rejects(
    ensureMcpOauthAccess(input),
    (e) => e instanceof McpOauthError && !e.message.includes("secret"),
  );
  assert.equal(writes, 0);
});

test("protected-resource challenge fallback stays on the MCP origin", async () => {
  const f = fixture();
  const challenge = (link: string) =>
    new Response(null, {
      status: 401,
      headers: {
        "www-authenticate": 'Bearer resource_metadata="' + link + '"',
      },
    });
  const link = "https://service.example/metadata";
  f.replies.unshift(new Response(null, { status: 404 }), challenge(link));
  await start(f);
  assert.deepEqual(
    f.calls.slice(1, 3).map(({ url, init }) => [url, init.method]),
    [
      [resource, "POST"],
      [link, "GET"],
    ],
  );
  const other = fixture();
  other.replies.unshift(
    new Response(null, { status: 404 }),
    challenge("https://elsewhere.example/metadata"),
  );
  await assert.rejects(start(other), McpOauthError);
  assert.equal(other.calls.length, 2);
});
test("reject redirects and recheck DNS before posting a code", async () => {
  const f = fixture(tokens, grant);
  const { credential, callback } = await start(f);
  await assert.rejects(
    completeOauthPaste(credential, callback, {
      ...f.options,
      lookupHost: async () => [
        { address: "93.184.216.34" },
        { address: "::1" },
      ],
    }),
    McpOauthError,
  );
  assert.equal(f.calls.length, 3);
  const other = fixture();
  other.replies[0] = Response.redirect("https://other.example/metadata");
  await assert.rejects(start(other), McpOauthError);
  assert.equal(other.calls.length, 1);
});
test("malformed token responses fail safely and cannot change the auth scheme", async () => {
  for (const bad of [
    { ...tokens, expires_in: {} },
    { ...tokens, token_type: "DPoP" },
    { ...tokens, access_token: "token\nunsafe" },
  ]) {
    const f = fixture(bad, grant);
    const { credential, callback } = await start(f);
    await assert.rejects(
      completeOauthPaste(credential, callback, f.options),
      McpOauthError,
    );
    assert.equal(f.calls.length, 4);
  }
});

test("rotating refresh survives a transient whoami outage without replaying the grant", async () => {
  for (const failure of [
    new Response(null, { status: 503 }),
    new Error("offline"),
  ]) {
    const rotated = {
      ...tokens,
      access_token: "fresh",
      refresh_token: "rotated",
    };
    const f = fixture(tokens, grant, rotated, failure, grant);
    const { credential, callback } = await start(f);
    let current = await completeOauthPaste(credential, callback, f.options);
    const input = {
      ...f.options,
      now: 4000000,
      read: () => current,
      write: (next: typeof current) => {
        current = next;
      },
    };
    const offset = f.calls.length;
    assert.equal(await ensureMcpOauthAccess(input), "fresh");
    assert.equal(current.refresh, "rotated");
    assert.deepEqual(
      f.calls
        .slice(offset)
        .map((c) => [c.init.method, new URL(c.url).pathname]),
      [
        ["POST", "/token"],
        ["GET", "/mcp/whoami"],
        ["GET", "/mcp/whoami"],
      ],
    );
  }
});

test("rotating refresh fails closed on denial, changed scope or persistent outage", async () => {
  for (const replies of [
    [new Response(null, { status: 401 })],
    [new Response(null, { status: 403 })],
    [{ ...grant, organization: { id: "different" } }],
    [new Response(null, { status: 503 }), new Response(null, { status: 503 })],
    [new Response(null, { status: 502 }), { ...grant, mode: "native" }],
  ]) {
    const f = fixture(
      tokens,
      grant,
      { ...tokens, refresh_token: "rotated" },
      ...replies,
      grant,
    );
    const { credential, callback } = await start(f);
    const current = await completeOauthPaste(credential, callback, f.options);
    const offset = f.calls.length;
    let writes = 0;
    await assert.rejects(
      ensureMcpOauthAccess({
        ...f.options,
        now: 4000000,
        read: () => current,
        write: () => {
          writes++;
        },
      }),
      McpOauthError,
    );
    assert.equal(writes, 0);
    assert.equal(f.calls.length - offset, 1 + replies.length);
    assert.deepEqual(f.delays, replies.length === 2 ? [30000] : []);
  }
});

async function signedIn(f: ReturnType<typeof fixture>) {
  const { credential, callback } = await start(f);
  return completeOauthPaste(credential, callback, f.options);
}
const diagnostic = (error: unknown) =>
  (error as McpOauthError & { diagnostic?: Record<string, unknown> })
    .diagnostic;

test("a failed refresh POST is shared by concurrent callers and never replayed", async () => {
  const f = fixture(tokens, grant, new Error("secret-timeout"));
  const current = await signedIn(f);
  let writes = 0;
  const input = {
    ...f.options,
    now: 4000000,
    read: () => current,
    write: () => {
      writes++;
    },
  };
  const offset = f.calls.length;
  const results = await Promise.allSettled([
    ensureMcpOauthAccess(input),
    ensureMcpOauthAccess(input),
  ]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    const error = (result as PromiseRejectedResult).reason;
    assert.ok(error instanceof McpOauthError);
    const { ms, ...rest } = diagnostic(error)!;
    assert.deepEqual(rest, { stage: "token", category: "network" });
    assert.ok(typeof ms === "number" && ms >= 0);
    assert.ok(!JSON.stringify([error.message, rest]).includes("secret"));
  }
  // A later task must not send the possibly consumed refresh token again.
  await assert.rejects(
    ensureMcpOauthAccess(input),
    (e) =>
      e instanceof McpOauthError &&
      diagnostic(e)?.stage === "token" &&
      diagnostic(e)?.category === "ambiguous",
  );
  assert.equal(f.calls.length - offset, 1);
  assert.equal(writes, 0);
  assert.deepEqual(f.delays, []);
});

test("safe identity checks retry once after 30s, rotated or not", async () => {
  for (const refresh_token of ["rotated", "test-refresh"])
    for (const failure of [
      new Response(null, { status: 504 }),
      new Error("offline"),
    ]) {
      const next = { ...tokens, access_token: "fresh", refresh_token };
      const f = fixture(tokens, grant, next, failure, grant);
      let current = await signedIn(f);
      const offset = f.calls.length;
      assert.equal(
        await ensureMcpOauthAccess({
          ...f.options,
          now: 4000000,
          read: () => current,
          write: (row: typeof current) => {
            current = row;
          },
        }),
        "fresh",
      );
      assert.equal(current.refresh, refresh_token);
      assert.deepEqual(f.delays, [30000]);
      assert.deepEqual(
        f.calls.slice(offset).map((c) => c.init.method),
        ["POST", "GET", "GET"],
      );
    }
});

test("resource DNS failures retry once after 30s; private answers fail closed", async () => {
  const f = fixture(tokens, grant);
  const current = await signedIn(f);
  let lookups = 0;
  const input = {
    ...f.options,
    read: () => current,
    write: () => {},
    lookupHost: async () => {
      if (lookups++ === 0) throw new Error("EAI_AGAIN secret");
      return [{ address: "93.184.216.34" }];
    },
  };
  assert.equal(await ensureMcpOauthAccess(input), "test-access");
  assert.deepEqual(f.delays, [30000]);
  f.delays.length = 0;
  await assert.rejects(
    ensureMcpOauthAccess({
      ...input,
      lookupHost: async () => [{ address: "10.0.0.1" }],
    }),
    (e) =>
      diagnostic(e)?.stage === "dns" && diagnostic(e)?.category === "denied",
  );
  assert.deepEqual(f.delays, []);
  lookups = 0;
  await assert.rejects(
    ensureMcpOauthAccess({
      ...input,
      lookupHost: async () => {
        lookups++;
        throw new Error("secret");
      },
    }),
    (e) =>
      e instanceof McpOauthError &&
      !e.message.includes("secret") &&
      diagnostic(e)?.stage === "dns" &&
      diagnostic(e)?.category === "network",
  );
  assert.equal(lookups, 2);
  assert.deepEqual(f.delays, [30000]);
  assert.equal(f.calls.length, 5);
});

test("concurrent refreshes of different credentials stay isolated", async () => {
  const bad = fixture(tokens, grant, new Error("down"));
  const good = fixture(tokens, grant, { ...tokens, access_token: "b2" }, grant);
  const a = await signedIn(bad);
  let b = await signedIn(good);
  assert.notEqual(a.grantBinding, b.grantBinding);
  const [left, right] = await Promise.allSettled([
    ensureMcpOauthAccess({
      ...bad.options,
      now: 4000000,
      read: () => a,
      write: () => assert.fail("must not persist"),
    }),
    ensureMcpOauthAccess({
      ...good.options,
      now: 4000000,
      read: () => b,
      write: (row: typeof b) => {
        b = row;
      },
    }),
  ]);
  assert.equal(left.status, "rejected");
  assert.deepEqual(right, { status: "fulfilled", value: "b2" });
  assert.equal(bad.calls.length, 6);
  assert.equal(good.calls.length, 7);
});
