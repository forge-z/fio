import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  beginCustomOauthLogin,
  ClientIdRequiredError,
  completeCustomOauthPaste,
} from "../src/custom-oauth.js";
import { MCP_OAUTH_REDIRECT_URI, McpOauthError } from "../src/mcp-oauth.js";

const resource = "https://service.example/team/mcp";
const metadata = "https://service.example/meta";
const issuer = "https://auth.example/team";
const issuerRedirect =
  MCP_OAUTH_REDIRECT_URI +
  "/921b7ce81622d184f7a46505ea697106e85a0bdc9b904b6061feb452e0a7188e";
const unauthorized = (header: string) =>
  new Response(null, { status: 401, headers: { "WWW-Authenticate": header } });
const challenge = (link = metadata) =>
  unauthorized(`Bearer realm="team", resource_metadata="${link}"`);
const protectedResource = {
  resource,
  authorization_servers: [issuer],
  scopes_supported: ["read", "write"],
};
const server = {
  issuer,
  authorization_endpoint: issuer + "/authorize",
  token_endpoint: issuer + "/token",
  registration_endpoint: issuer + "/register",
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};
function fixture(...replies: unknown[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return {
    calls,
    options: {
      resource,
      bot: "bot",
      name: "tools",
      fetchImpl,
      lookupHost: async () => [{ address: "93.184.216.34" }],
      now: 100,
    },
  };
}

test("custom login discovers the challenged resource and path issuer, registers a public client and binds S256 to this login", async () => {
  const { options, calls } = fixture(challenge(), protectedResource, server, {
    client_id: "client",
  });
  const { credential, url } = await beginCustomOauthLogin(options);
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      resource,
      metadata,
      "https://auth.example/.well-known/oauth-authorization-server/team",
      server.registration_endpoint,
    ],
  );
  for (const { init } of calls) {
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).has("authorization"), false);
  }
  assert.equal(JSON.parse(String(calls[0].init.body)).method, "initialize");
  assert.match(
    new Headers(calls[0].init.headers).get("accept")!,
    /text\/event-stream/,
  );
  const registration = JSON.parse(String(calls[3].init.body));
  assert.equal(registration.token_endpoint_auth_method, "none");
  assert.deepEqual(registration.redirect_uris, [issuerRedirect]);
  const pending = credential.pending!;
  assert.ok(pending.state.length >= 22);
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
    response_type: "code",
    client_id: "client",
    resource,
    redirect_uri: issuerRedirect,
    scope: "read write",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(pending.verifier)
      .digest("base64url"),
    state: pending.state,
  });
});

test("unavailable public registration requests a client ID and a supplied ID skips registration", async () => {
  for (const registration_endpoint of [
    undefined,
    server.registration_endpoint,
  ]) {
    const discovery = [
      challenge(),
      protectedResource,
      { ...server, registration_endpoint },
    ];
    const failed = fixture(
      ...discovery,
      new Response("secret", { status: 403 }),
    );
    await assert.rejects(
      beginCustomOauthLogin(failed.options),
      (error) =>
        error instanceof ClientIdRequiredError &&
        error.message.includes(issuerRedirect),
    );
    const { options, calls } = fixture(...discovery);
    const { credential, url } = await beginCustomOauthLogin({
      ...options,
      clientId: "public",
    });
    assert.equal(credential.clientId, "public");
    assert.equal(new URL(url).searchParams.get("redirect_uri"), issuerRedirect);
    assert.equal(calls.length, 3);
  }
});

test("client ID fallback rejects a redirect change on rediscovery", async () => {
  const { options } = fixture(challenge(), protectedResource, {
    ...server,
    authorization_response_iss_parameter_supported: true,
  });
  await assert.rejects(
    beginCustomOauthLogin({
      ...options,
      clientId: "public",
      expectedRedirectUri: issuerRedirect,
    }),
    McpOauthError,
  );
});

test("without a challenge URL discovery tries path then root, honoring scope from the challenge", async () => {
  const { options, calls } = fixture(
    new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer scope="read"' },
    }),
    new Response(null, { status: 404 }),
    protectedResource,
    server,
    { client_id: "client", redirect_uris: [issuerRedirect] },
  );
  const { url } = await beginCustomOauthLogin(options);
  assert.deepEqual(
    calls.slice(1, 3).map((c) => c.url),
    [
      "https://service.example/.well-known/oauth-protected-resource/team/mcp",
      "https://service.example/.well-known/oauth-protected-resource",
    ],
  );
  assert.equal(new URL(url).searchParams.get("scope"), "read");
  assert.equal(JSON.parse(String(calls.at(-1)!.init.body)).scope, "read");
});

for (const [description, header, expectedScope, expectedUrl] of [
  [
    "ignores parameter-like text inside escaped quotes",
    String.raw`Bearer error_description="try \"again, scope=admin, Bearer realm=x\"", scope="read", resource_metadata="${metadata}"`,
    "read",
    metadata,
  ],
  [
    "finds Bearer after another challenge and unescapes its values",
    String.raw`Basic realm="team, Bearer scope=admin", bEaReR resource_metadata="https:\/\/service.example/meta", SCOPE = "re\ad", Digest realm="other"`,
    "read",
    metadata,
  ],
  [
    "ignores scope and metadata belonging to a later challenge",
    'Bearer realm="team", Basic realm="other", scope="admin", resource_metadata="https://service.example/wrong"',
    "read write",
    "https://service.example/.well-known/oauth-protected-resource/team/mcp",
  ],
]) {
  test(`custom discovery ${description}`, async () => {
    const { options, calls } = fixture(
      unauthorized(header),
      protectedResource,
      server,
      { client_id: "client" },
    );
    const { url } = await beginCustomOauthLogin(options);
    assert.equal(new URL(url).searchParams.get("scope"), expectedScope);
    assert.equal(calls[1].url, expectedUrl);
    assert.equal(JSON.parse(String(calls[3].init.body)).scope, expectedScope);
  });
}

for (const header of [
  'Bearer scope="read", Basic realm="x", BEARER scope="write"',
  'Bearer scope=read, Scope="write"',
  `Bearer resource_metadata="${metadata}", RESOURCE_METADATA="${metadata}"`,
  'Bearer realm="a", realm="b"',
  'Bearer scope=""',
  'Bearer error_description="unterminated, scope=admin',
]) {
  test(`rejects invalid challenge before fetching metadata: ${header}`, async () => {
    const { options, calls } = fixture(
      unauthorized(header),
      protectedResource,
      server,
      { client_id: "client" },
    );
    await assert.rejects(beginCustomOauthLogin(options), McpOauthError, header);
    assert.equal(calls.length, 1);
  });
}

for (const mode of [
  "form_post",
  "fragment",
  "query&response_mode=fragment",
  "query",
]) {
  test(`custom authorization requires query response mode: ${mode}`, async () => {
    const { options, calls } = fixture(
      challenge(),
      protectedResource,
      {
        ...server,
        authorization_endpoint:
          server.authorization_endpoint + "?response_mode=" + mode,
      },
      { client_id: "client" },
    );
    if (mode === "query") {
      const { url } = await beginCustomOauthLogin(options);
      assert.equal(new URL(url).searchParams.get("response_mode"), "query");
    } else {
      await assert.rejects(beginCustomOauthLogin(options), McpOauthError, mode);
      assert.equal(calls.length, 3);
    }
  });
}

test("rejects unsafe metadata, redirects, confidential clients and unsupported PKCE without echoing remote input", async () => {
  const foreign = "https://other.example/secret";
  for (const replies of [
    [challenge(foreign)],
    [challenge(), Response.redirect(foreign)],
    [challenge(), { ...protectedResource, resource: foreign }],
    [
      challenge(),
      {
        ...protectedResource,
        authorization_servers: ["https://127.0.0.1/secret"],
      },
    ],
    ...[
      { issuer: foreign },
      { authorization_endpoint: foreign },
      { token_endpoint: foreign },
      { registration_endpoint: foreign },
      { code_challenge_methods_supported: undefined },
      { code_challenge_methods_supported: ["plain"] },
      { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
    ].map((overrides) => [
      challenge(),
      protectedResource,
      { ...server, ...overrides },
    ]),
    [
      challenge(),
      protectedResource,
      server,
      {
        client_id: "client",
        client_secret: "secret",
        token_endpoint_auth_method: "client_secret_post",
      },
    ],
    [new Error("secret")],
  ]) {
    const { options, calls } = fixture(...replies);
    await assert.rejects(
      beginCustomOauthLogin(options),
      (error) =>
        error instanceof McpOauthError &&
        !/secret|Executor/.test(error.message),
    );
    assert.ok(calls.length <= replies.length);
  }
});

test("rejects resources with queries or credentials before the probe", async () => {
  for (const target of [
    resource + "?secret",
    resource + "#secret",
    "https://secret@service.example/",
    "http://service.example/",
    "https://127.0.0.1/",
  ]) {
    const { options, calls } = fixture();
    await assert.rejects(
      beginCustomOauthLogin({ ...options, resource: target }),
      McpOauthError,
    );
    assert.equal(calls.length, 0);
  }
});

test("without advertised iss, even a matching state cannot redeem another issuer's callback", async () => {
  const other = issuer + "/";
  const second = fixture(
    challenge(),
    { ...protectedResource, authorization_servers: [other] },
    { ...server, issuer: other },
    { client_id: "client" },
  );
  const login = await beginCustomOauthLogin(second.options);
  const otherRedirect = new URL(login.url).searchParams.get("redirect_uri")!;
  const { options, calls } = fixture(
    challenge(),
    protectedResource,
    { ...server, authorization_response_iss_parameter_supported: false },
    { client_id: "client" },
    { access_token: "access", refresh_token: "refresh" },
  );
  const { credential, url } = await beginCustomOauthLogin(options);
  const query = "?code=test&state=" + credential.pending!.state;
  for (const invalid of [
    otherRedirect + query,
    otherRedirect + query + "&iss=" + issuer,
    MCP_OAUTH_REDIRECT_URI + query,
    issuerRedirect + query + "&iss=" + other,
  ]) {
    await assert.rejects(
      completeCustomOauthPaste(credential, invalid, options),
      {
        category: "callback",
      },
    );
  }
  assert.equal(calls.length, 4);
  const redirect = new URL(url).searchParams.get("redirect_uri");
  assert.equal(redirect, issuerRedirect);
  await completeCustomOauthPaste(credential, redirect + query, options);
  const form = new URLSearchParams(String(calls[4].init.body));
  assert.equal(form.get("redirect_uri"), redirect);
});

test("oversized custom callback input is rejected before exchange", async () => {
  const { options, calls } = fixture(challenge(), protectedResource, server, {
    client_id: "client",
  });
  const { credential } = await beginCustomOauthLogin(options);
  const callback =
    issuerRedirect +
    "?code=valid&state=" +
    credential.pending!.state +
    "&extra=" +
    "a".repeat(65536);
  await assert.rejects(
    completeCustomOauthPaste(credential, callback, options),
    { category: "callback" },
  );
  assert.equal(calls.length, 4);
});

test("callback uses the stored verifier and exact resource only after verifying state, issuer and destination", async () => {
  const { options, calls } = fixture(
    challenge(),
    protectedResource,
    {
      ...server,
      authorization_response_iss_parameter_supported: true,
      grant_types_supported: ["authorization_code", "refresh_token"],
    },
    { client_id: "client", redirect_uris: [MCP_OAUTH_REDIRECT_URI] },
    {
      access_token: "access",
      refresh_token: "refresh",
      token_type: "Bearer",
      expires_in: 3600,
    },
  );
  const { credential, url } = await beginCustomOauthLogin(options);
  assert.deepEqual(JSON.parse(String(calls[3].init.body)).redirect_uris, [
    MCP_OAUTH_REDIRECT_URI,
  ]);
  const redirect = new URL(url).searchParams.get("redirect_uri");
  assert.equal(redirect, MCP_OAUTH_REDIRECT_URI);
  const pending = credential.pending!;
  const code = "opaque+/=".repeat(512);
  const callback =
    redirect + "?code=" + encodeURIComponent(code) + "&state=" + pending.state;
  const full = callback + "&iss=" + encodeURIComponent(issuer);
  for (const invalid of [
    callback,
    callback + "&iss=https://other.example",
    callback + "&iss=" + issuer + "/",
    full.replace("callback", "other"),
    full + "&state=x",
    full.replace(pending.state, "wrong"),
    full.replace("127.0.0.1", "localhost"),
    full + "#fragment",
    full + "&extra=two words",
    full + "&error=denied",
  ]) {
    await assert.rejects(
      completeCustomOauthPaste(credential, invalid, options),
      McpOauthError,
    );
  }
  assert.equal(calls.length, 4);
  const next = await completeCustomOauthPaste(
    JSON.parse(JSON.stringify(credential)),
    full,
    options,
  );
  assert.equal(next.pending, undefined);
  assert.equal(next.access, "access");
  assert.equal(next.refresh, "refresh");
  assert.equal(calls.length, 5);
  assert.equal(calls[4].url, server.token_endpoint);
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(String(calls[4].init.body))),
    {
      grant_type: "authorization_code",
      code,
      resource,
      client_id: "client",
      code_verifier: pending.verifier,
      redirect_uri: MCP_OAUTH_REDIRECT_URI,
    },
  );
});

for (const grant of ["authorization_code", "refresh_token"]) {
  test(`rejects a server advertising only ${grant} before registration`, async () => {
    const { options, calls } = fixture(
      challenge(),
      protectedResource,
      { ...server, grant_types_supported: [grant] },
      { client_id: "client" },
    );
    await assert.rejects(beginCustomOauthLogin(options), McpOauthError);
    assert.equal(calls.length, 3);
  });
}

test("rejects incompatible grant, response and registration metadata", async () => {
  for (const [as, client] of [
    [{ grant_types_supported: ["client_credentials"] }, {}],
    [{ response_types_supported: ["token"] }, {}],
    [{ authorization_response_iss_parameter_supported: "true" }, {}],
    [{}, { client_secret: "private" }],
    [{}, { redirect_uris: [MCP_OAUTH_REDIRECT_URI] }],
    [{}, { redirect_uris: ["https://other.example"] }],
  ]) {
    const { options } = fixture(
      challenge(),
      protectedResource,
      { ...server, ...as },
      { client_id: "client", ...client },
    );
    await assert.rejects(beginCustomOauthLogin(options), McpOauthError);
  }
});

test("rejects ambiguous endpoint syntax and attacker-controlled authorization parameters", async () => {
  for (const authorization_endpoint of [
    "https:////auth.example/authorize",
    "https://@auth.example/authorize",
    issuer + "/authorize?request_uri=https://evil.example/override",
    issuer + "/authorize?access_token=secret",
  ]) {
    const { options, calls } = fixture(
      challenge(),
      protectedResource,
      { ...server, authorization_endpoint },
      { client_id: "client" },
    );
    await assert.rejects(beginCustomOauthLogin(options), McpOauthError);
    assert.equal(calls.length, 3);
  }
});
