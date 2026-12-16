// Adapted from pi-bot's src/mcp-oauth.ts.
// Copyright (c) 2026 ForgeZ, MIT License.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { refreshGuard } from "./secrets.js";
import {
  LocalPageError,
  mcpNetworkAddress,
  type LookupHost,
} from "./web/local.js";

export const EXECUTOR_MCP_URL = "https://mcp.executor.sh/mcp";
export const MCP_OAUTH_REDIRECT_URI = "http://127.0.0.1:33418/callback";
const scope = "mcp offline_access";
const modes = ["automatic", "model", "native"];

/** Sanitized failure context: never a raw error, URL or token. */
export interface OauthDiagnostic {
  stage: "read" | "validate" | "dns" | "token" | "whoami" | "persist";
  category: string;
  ms: number;
}
export class McpOauthError extends Error {
  diagnostic?: OauthDiagnostic;
  retryable = false;
  constructor(
    message?: string,
    readonly category = "invalid",
  ) {
    super(message);
  }
}
class TransportError extends McpOauthError {
  constructor(category: "timeout" | "network") {
    super("The sign-in request failed. Try again.", category);
  }
}
class HttpError extends McpOauthError {
  constructor(status: number) {
    super(
      "Sign-in could not be verified.",
      [502, 503, 504].includes(status) ? "unavailable" : "denied",
    );
  }
}
export interface OauthOptions {
  /** Relay lifetime, independent of any one request's cancellation. */
  shutdown?: AbortSignal;
  fetchImpl?: typeof fetch;
  lookupHost?: LookupHost;
  privateHosts?: readonly string[];
  now?: number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
interface OAuthGrant {
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  issuer: string;
  pending?: { state: string; verifier: string; createdAt: number };
  access?: string;
  refresh?: string;
  expires?: number;
  grantBinding?: string;
}
export interface CustomOauthCredential extends OAuthGrant {
  type: "custom-oauth";
  bot: string;
  name: string;
  requireIssuer?: boolean;
}
export interface McpOauthCredential extends OAuthGrant {
  type: "oauth";
  executorUrl: string;
  connectionId?: string;
  organizationId?: string;
  mode?: string;
}
export type OauthCredential = McpOauthCredential | CustomOauthCredential;

function check(
  condition: unknown,
  message = "Sign-in could not be verified.",
  category?: string,
): asserts condition {
  if (!condition) throw new McpOauthError(message, category);
}
export function text(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && !/[\s\p{Cc}]/u.test(value)
  );
}
function https(value: unknown) {
  if (
    !text(value) ||
    !/^https:\/\//i.test(value) ||
    /[#\\]/.test(value) ||
    !URL.canParse(value)
  )
    return;
  const url = new URL(value);
  if (!url.username && !url.password && !url.port) return url;
}
export function customHttps(value: unknown) {
  if (typeof value === "string" && /^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(value))
    return https(value);
}
export function executorOauthUrl(value: unknown) {
  const url = https(value);
  if (!url || !/^\/mcp\/?$/.test(url.pathname)) return;
  const params = url.searchParams;
  for (const [key, val] of params) {
    if (params.getAll(key).length !== 1) return;
    if (
      key === "connection"
        ? !/^[\w-]{1,64}$/.test(val)
        : key !== "elicitation_mode" || !modes.includes(val)
    )
      return;
  }
  url.pathname = "/mcp";
  params.sort();
  return url.href;
}
function audience(endpoint: string) {
  const url = new URL(endpoint);
  if (url.searchParams.get("elicitation_mode") === "model")
    url.searchParams.delete("elicitation_mode");
  return url.href;
}
function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
async function endpoint(
  value: unknown,
  options: OauthOptions,
  signal = AbortSignal.timeout(15000),
) {
  const url = https(value);
  check(url, "Use a public HTTPS URL.");
  const address = await mcpNetworkAddress(
    url,
    options.lookupHost,
    signal,
    options.privateHosts,
  ).catch((error) => {
    if (error instanceof LocalPageError) return undefined;
    throw new TransportError(signal.aborted ? "timeout" : "network");
  });
  check(address, "Use a public HTTPS URL.", "denied");
  return { url, address };
}
const transient = (error: unknown) =>
  error instanceof McpOauthError &&
  ["timeout", "network", "unavailable"].includes(error.category);
// Retry a safe step once after a pause. Never wrap a token exchange.
async function retry<T>(
  step: () => Promise<T>,
  options: OauthOptions,
  cancel?: AbortSignal,
  keepAlive = false,
) {
  try {
    return await step();
  } catch (error) {
    if (!transient(error)) throw error;
  }
  live(cancel);
  if (options.delay) await options.delay(30000, cancel);
  else await pause(30000, cancel, keepAlive);
  live(cancel);
  return step();
}
const pause = (
  ms: number,
  signal: AbortSignal | undefined,
  keepAlive: boolean,
) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!keepAlive) timer.unref();
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
const live = (cancel?: AbortSignal) =>
  check(!cancel?.aborted, "Token refresh stopped.", "cancelled");

// Connect to the checked address, keeping the original host for TLS and Host.
function pinned(url: URL, address: string, init: RequestInit) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        signal: init.signal!,
        agent: false,
        lookup(_host, options, done) {
          const family = isIP(address);
          if (options.all) done(null, [{ address, family }]);
          else done(null, address, family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) res.destroy(new Error("Oversized response"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode > 599) {
            reject(new McpOauthError("Invalid response status."));
            return;
          }
          resolve(
            new Response(
              size && ![204, 205, 304].includes(res.statusCode)
                ? Buffer.concat(chunks)
                : null,
              {
                status: res.statusCode,
                headers: {
                  "www-authenticate": res.headers["www-authenticate"] ?? "",
                },
              },
            ),
          );
        });
      },
    );
    req.on("error", reject);
    req.end(init.body?.toString());
  });
}
export async function send(
  target: unknown,
  options: OauthOptions,
  body?: URLSearchParams | string,
  {
    bearer,
    exchange,
    probe,
  }: { bearer?: string; exchange?: Progress; probe?: boolean } = {},
) {
  const signal = AbortSignal.timeout(15000);
  const { url, address } = await endpoint(target, options, signal);
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    headers: {
      accept: probe
        ? "application/json, text/event-stream"
        : "application/json",
      ...(body
        ? {
            "content-type":
              typeof body === "string"
                ? "application/json"
                : "application/x-www-form-urlencoded",
          }
        : {}),
      ...(bearer ? { authorization: "Bearer " + bearer } : {}),
    },
    body,
    redirect: "error",
    signal,
  };
  // Token endpoint DNS can outlive shutdown. There is no await between
  // committing this exchange to the drain and dispatching its POST.
  if (exchange) {
    live(exchange.cancel);
    exchange.beforeDispatch?.();
    exchange.dispatched = true;
  }
  try {
    const response = await (options.fetchImpl
      ? options.fetchImpl(url.href, init)
      : pinned(url, address, init));
    check(
      (response.status < 300 || response.status >= 400) &&
        !response.redirected &&
        (!response.url || response.url === url.href),
    );
    return response;
  } catch (error) {
    if (error instanceof McpOauthError) throw error;
    throw new TransportError(signal.aborted ? "timeout" : "network");
  }
}
export async function json(response: Response) {
  if (!response.ok) throw new HttpError(response.status);
  return record(await response.json().catch(() => undefined));
}
// RFC 9700 mix-up defense when the server does not promise an iss parameter.
export function customRedirectUri(issuer: string, requireIssuer?: boolean) {
  if (requireIssuer) return MCP_OAUTH_REDIRECT_URI;
  const hash = createHash("sha256").update(issuer).digest("hex");
  return `${MCP_OAUTH_REDIRECT_URI}/${hash}`;
}
export function startPkce(
  authorize: URL,
  clientId: string,
  resource: string,
  scope?: string,
  now = Date.now(),
  redirectUri = MCP_OAUTH_REDIRECT_URI,
) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    resource,
    ...(scope ? { scope } : {}),
  }))
    authorize.searchParams.set(key, value);
  return { state, verifier, createdAt: now };
}
// Executor accepts separate public HTTPS endpoints advertised by its issuer.
// Custom logins additionally bind both endpoints to the issuer's origin.
export async function authorizationEndpoints(
  as: Record<string, unknown>,
  customOrigin: string | undefined,
  options: OauthOptions,
) {
  if (customOrigin !== undefined)
    check(
      customHttps(as.authorization_endpoint)?.origin === customOrigin &&
        customHttps(as.token_endpoint)?.origin === customOrigin,
    );
  const { url: authorize } = await endpoint(as.authorization_endpoint, options);
  const { url: token } = await endpoint(as.token_endpoint, options);
  if (customOrigin === undefined) return { authorize, token };
  // Custom callbacks can only read the query. Reject conflicting modes
  // and parameters that could override the current flow (e.g. request_uri).
  let hasMode = false;
  for (const [key, value] of authorize.searchParams) {
    const name = key.toLowerCase();
    if (name === "response_mode") {
      check(!hasMode && value === "query");
      hasMode = true;
      continue;
    }
    check(
      ![
        "request",
        "request_uri",
        "access_token",
        "refresh_token",
        "client_secret",
        "code",
        "code_verifier",
        "resource",
        "scope",
        "redirect_uri",
        "client_id",
        "state",
        "response_type",
        "code_challenge",
        "code_challenge_method",
      ].includes(name),
    );
  }
  return { authorize, token };
}
export function registrationRequest(
  scope?: string,
  redirectUri = MCP_OAUTH_REDIRECT_URI,
) {
  return JSON.stringify({
    client_name: "Fio",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "native",
    scope,
  });
}
export async function beginMcpOauthLogin(
  options: OauthOptions & { resource: string },
) {
  const executorUrl = executorOauthUrl(options.resource);
  check(
    executorUrl,
    "Use an HTTPS Executor /mcp URL with a valid connection and approval mode.",
  );
  const resource = audience(executorUrl);
  const url = new URL(executorUrl);
  let response = await send(
    url.origin + "/.well-known/oauth-protected-resource/mcp" + url.search,
    options,
  );
  if (!response.ok) {
    const probe = await send(executorUrl, options, "{}");
    const link = /resource_metadata="([^"]+)"/i.exec(
      probe.headers.get("www-authenticate") ?? "",
    )?.[1];
    check(https(link)?.origin === url.origin);
    response = await send(link, options);
  }
  const metadata = await json(response);
  const published = executorOauthUrl(metadata.resource);
  check(
    published &&
      audience(published) === resource &&
      Array.isArray(metadata.authorization_servers),
  );
  const { url: issuer } = await endpoint(
    metadata.authorization_servers[0],
    options,
  );
  check(!issuer.search);
  const as = await json(
    await send(
      issuer.origin +
        "/.well-known/oauth-authorization-server" +
        issuer.pathname.replace(/\/$/, ""),
      options,
    ),
  );
  check(https(as.issuer)?.href === issuer.href);
  for (const [field, method] of [
    ["code_challenge_methods_supported", "S256"],
    ["token_endpoint_auth_methods_supported", "none"],
  ]) {
    const methods = as[field];
    check(
      methods === undefined ||
        (Array.isArray(methods) && methods.includes(method)),
    );
  }
  const { authorize, token } = await authorizationEndpoints(
    as,
    undefined,
    options,
  );
  const registration = await json(
    await send(as.registration_endpoint, options, registrationRequest(scope)),
  );
  const clientId = registration.client_id;
  check(text(clientId));
  const credential: McpOauthCredential = {
    type: "oauth",
    clientId,
    executorUrl,
    resource,
    issuer: issuer.href,
    tokenEndpoint: token.href,
    pending: startPkce(authorize, clientId, resource, scope, options.now),
  };
  return { credential, url: authorize.href };
}
function matches(endpoint: string, connection: unknown, mode: unknown) {
  const query = new URL(endpoint).searchParams;
  return (
    text(connection) &&
    text(mode) &&
    modes.includes(mode) &&
    (!query.has("connection") || query.get("connection") === connection) &&
    (!query.has("elicitation_mode") || query.get("elicitation_mode") === mode)
  );
}
export function verifiedExecutorOauth(
  c: McpOauthCredential | undefined,
  url: string,
): boolean {
  return !!(
    c &&
    c.type === "oauth" &&
    text(url) &&
    executorOauthUrl(url) === url &&
    c.executorUrl === url &&
    c.resource === audience(url) &&
    text(c.refresh) &&
    text(c.clientId) &&
    https(c.tokenEndpoint) &&
    text(c.organizationId) &&
    text(c.grantBinding) &&
    matches(url, c.connectionId, c.mode) &&
    !c.pending
  );
}

/** A refresh can rotate both tokens, but cannot change the verified grant. */
export function sameExecutorGrant(
  current: McpOauthCredential,
  initial: McpOauthCredential,
) {
  return (
    verifiedExecutorOauth(current, initial.executorUrl) &&
    current.resource === initial.resource &&
    current.grantBinding === initial.grantBinding &&
    current.connectionId === initial.connectionId &&
    current.organizationId === initial.organizationId &&
    current.mode === initial.mode &&
    current.issuer === initial.issuer &&
    current.clientId === initial.clientId &&
    current.tokenEndpoint === initial.tokenEndpoint
  );
}

// Keep the authorization server separate from the resource server. A
// stored endpoint is untrusted on every read, including a timer refresh.
function boundIssuer(c: CustomOauthCredential) {
  const issuer = customHttps(c.issuer);
  const token = customHttps(c.tokenEndpoint);
  return !!issuer && !c.issuer.includes("?") && token?.origin === issuer.origin;
}

export function verifiedCustomOauth(
  c: CustomOauthCredential | undefined,
  bot: string | undefined,
  name: string,
  url: string,
) {
  return !!(
    c &&
    c.type === "custom-oauth" &&
    bot &&
    c.bot === bot &&
    c.name === name &&
    c.resource === url &&
    customHttps(url) &&
    !url.includes("?") &&
    boundIssuer(c) &&
    text(c.clientId) &&
    text(c.refresh) &&
    text(c.grantBinding) &&
    !c.pending
  );
}

export function oauthResource(c: OauthCredential) {
  return c.type === "oauth" ? c.executorUrl : c.resource;
}

export function sameOauthGrant(
  current: OauthCredential,
  initial: OauthCredential,
) {
  if (initial.type === "oauth")
    return current.type === "oauth" && sameExecutorGrant(current, initial);
  return (
    current.type === "custom-oauth" &&
    verifiedCustomOauth(current, initial.bot, initial.name, initial.resource) &&
    current.grantBinding === initial.grantBinding &&
    current.clientId === initial.clientId &&
    current.issuer === initial.issuer &&
    current.tokenEndpoint === initial.tokenEndpoint
  );
}

interface Progress {
  stage: OauthDiagnostic["stage"];
  rotated: boolean;
  cancel?: AbortSignal;
  dispatched?: boolean;
  beforeDispatch?: () => void;
}
async function exchange<C extends OauthCredential>(
  c: C,
  fields: Record<string, string>,
  options: OauthOptions,
  at: Progress = { stage: "token", rotated: false },
): Promise<C> {
  if (c.type === "custom-oauth")
    check(
      boundIssuer(c) && customHttps(c.resource) && !c.resource.includes("?"),
      "Invalid sign-in destination.",
    );
  at.stage = "token";
  const form = new URLSearchParams({
    ...fields,
    client_id: c.clientId,
    resource: c.resource,
  });
  const tokens = await json(
    await send(c.tokenEndpoint, options, form, { exchange: at }),
  );
  const access = tokens.access_token;
  const refresh = tokens.refresh_token ?? c.refresh;
  const rawTtl = tokens.expires_in ?? 60;
  check(typeof rawTtl === "number" || typeof rawTtl === "string");
  const ttl = Number(rawTtl);
  check(
    (tokens.token_type === undefined ||
      (typeof tokens.token_type === "string" &&
        tokens.token_type.toLowerCase() === "bearer")) &&
      text(access) &&
      text(refresh) &&
      Number.isSafeInteger(ttl * 1000) &&
      ttl > 0,
    "The service did not return usable access and refresh tokens.",
  );
  at.rotated = fields.grant_type === "refresh_token" && refresh !== c.refresh;
  const next = {
    ...c,
    access,
    refresh,
    expires: (options.now ?? Date.now()) + ttl * 1000,
    grantBinding: c.grantBinding ?? randomBytes(16).toString("hex"),
  };
  if (c.type === "oauth")
    Object.assign(
      next,
      await executorIdentity(
        c,
        access,
        options,
        at,
        fields.grant_type === "refresh_token",
      ),
    );
  else
    check(
      /^[!-~]+$/.test(access) &&
        (tokens.resource === undefined || tokens.resource === c.resource) &&
        (tokens.iss === undefined || tokens.iss === c.issuer),
      "The token does not match this sign-in.",
      "mismatch",
    );
  delete next.pending;
  return next;
}

async function executorIdentity(
  c: McpOauthCredential,
  access: string,
  options: OauthOptions,
  at: Progress,
  refreshing: boolean,
) {
  const who = new URL(c.executorUrl);
  who.pathname += "/whoami";
  at.stage = "whoami";
  // The issuer may already have consumed the old refresh token. Retry only
  // the read-only identity check, never the token exchange or the task.
  const verify = async () =>
    json(await send(who.href, options, undefined, { bearer: access }));
  const data = await (refreshing
    ? // The retry delay may be the only thing keeping a draining relay alive.
      retry(verify, options, undefined, true)
    : verify());
  const { kind, id: connectionId } = record(data.access);
  const organizationId = record(data.organization).id;
  const mode = data.mode;
  check(
    kind === "connection" &&
      text(connectionId) &&
      text(organizationId) &&
      text(mode) &&
      matches(c.executorUrl, connectionId, mode),
    "Choose a scoped Executor connection with a supported approval mode matching the URL.",
    "mismatch",
  );
  if (c.grantBinding)
    check(
      connectionId === c.connectionId &&
        organizationId === c.organizationId &&
        mode === c.mode,
      "Executor grant changed. Sign in again.",
      "mismatch",
    );
  return { connectionId, organizationId, mode };
}

export function completeOauthPaste(
  c: McpOauthCredential,
  input: string,
  options: OauthOptions = {},
) {
  return completePaste(c, input, options);
}
export async function completeCustomOauthPaste(
  c: CustomOauthCredential,
  input: string,
  options: OauthOptions = {},
) {
  try {
    return await completePaste(c, input, options);
  } catch (error) {
    if (error instanceof McpOauthError && error.category === "callback")
      throw error;
    throw new McpOauthError(
      "Could not sign in. Check that the service allows public clients and refresh tokens.",
    );
  }
}

async function completePaste<C extends OauthCredential>(
  c: C,
  input: string,
  options: OauthOptions = {},
) {
  const pending = c.pending;
  const age = (options.now ?? Date.now()) - (pending?.createdAt ?? 0);
  const custom = c.type === "custom-oauth";
  if (custom)
    check(
      input.length <= 64 * 1024,
      "The callback URL is too long.",
      "callback",
    );
  const value = input.trim();
  const redirectUri = custom
    ? customRedirectUri(c.issuer, c.requireIssuer)
    : MCP_OAUTH_REDIRECT_URI;
  const category = custom ? "callback" : "invalid";
  check(
    pending &&
      age >= 0 &&
      age < 900000 &&
      value.startsWith(redirectUri + "?") &&
      !value.includes("#") &&
      (!custom || !/[\s\p{Cc}]/u.test(value)) &&
      URL.canParse(value),
    "Paste the full redirect URL from the latest sign-in.",
    category,
  );
  const query = new URL(value).searchParams;
  const code = query.get("code");
  const state = Buffer.from(query.get("state") ?? "");
  const expected = Buffer.from(pending.state);
  check(
    ["state", "code", "iss"].every((k) => query.getAll(k).length <= 1) &&
      text(code) &&
      (custom || code.length <= 512) &&
      !query.has("error") &&
      state.length === expected.length &&
      timingSafeEqual(expected, state) &&
      (custom
        ? (!c.requireIssuer && !query.has("iss")) ||
          query.get("iss") === c.issuer
        : !query.has("iss") || https(query.get("iss"))?.href === c.issuer),
    "The callback does not match this sign-in.",
    category,
  );
  return exchange(
    c,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: pending.verifier,
    },
    options,
  );
}

type RefreshGuard = ReturnType<typeof refreshGuard>;
type AccessInput<C extends OauthCredential> = OauthOptions & {
  guard?: RefreshGuard;
  resource: string;
  read: () => C | undefined;
  write: (value: C) => void | Promise<void>;
  /** Refresh when the access token expires within this many ms. */
  refreshBefore?: number;
  /** Abandons a refresh that has not sent its token request yet. */
  cancel?: AbortSignal;
};
// One refresh per identity and token generation, shared by chats, schedules
// and timers.
interface Flight {
  promise: Promise<string>;
  progress: Progress;
  relays: Set<AbortSignal>;
}
const flights = new Map<string, Flight>();

/** Once shutdown is signalled no new POST can start for this relay. */
export async function drainMcpOauth(shutdown: AbortSignal) {
  const pending = [];
  for (const flight of flights.values())
    if (flight.progress.dispatched && flight.relays.has(shutdown))
      pending.push(flight.promise);
  await Promise.allSettled(pending);
}
// Refresh tokens that may have been consumed without the result being saved.
const spent = new Set<string>();
// Grants the issuer denied or changed: their access tokens are not used.
const blocked = new Set<string>();
const identity = (c: OauthCredential, resource: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        c.grantBinding,
        resource,
        c.type,
        c.clientId,
        c.issuer,
        c.tokenEndpoint,
        ...(c.type === "oauth"
          ? [c.organizationId, c.mode, c.connectionId]
          : [c.bot, c.name]),
        c.refresh,
      ]),
    )
    .digest("hex");
function allowedIdentity(current: OauthCredential) {
  const key = identity(current, oauthResource(current));
  check(!blocked.has(key), "Sign in again.", "denied");
  return key;
}

/** Final synchronous check on a freshly read, pinned credential. */
export function currentMcpOauthAccess(
  current: OauthCredential,
  now = Date.now(),
  guard?: RefreshGuard,
) {
  const key = allowedIdentity(current);
  const state = guard?.state(key);
  check(state !== "denied", "Sign in again.", "denied");
  check(state !== "pending", "OAuth refresh in progress.", "busy");
  check(
    !flights.has(key) &&
      text(current.access) &&
      Number.isFinite(current.expires) &&
      current.expires! > now,
    "OAuth grant changed.",
    "stale",
  );
  return current.access;
}

function failed(
  stage: OauthDiagnostic["stage"],
  error: unknown,
  started: number,
) {
  const result =
    error instanceof McpOauthError
      ? error
      : new McpOauthError("Sign in again.");
  result.diagnostic ??= {
    stage,
    category: result.category,
    ms: Math.round(performance.now() - started),
  };
  return result;
}
// A contender may observe a crash instead of a slow owner. Bound the wait
// without ever taking over an outstanding reservation.
async function waitForRefresh(
  guard: RefreshGuard,
  key: string,
  signal: AbortSignal | undefined,
  mode: "read" | "refresh",
) {
  const deadline = performance.now() + 3000;
  for (;;) {
    live(signal);
    if (mode === "refresh") {
      const release = guard.reserve(key);
      if (release) return release;
    }
    const state = guard.state(key);
    if (mode === "read" && state !== "pending") return;
    check(state !== "denied" && state !== "ambiguous", "Sign in again.", state);
    check(performance.now() < deadline, "OAuth refresh in progress.", "busy");
    await sleep(50, undefined, { signal }).catch(() => live(signal));
  }
}

function sameGeneration(saved: OauthCredential, current: OauthCredential) {
  return (
    saved.refresh === current.refresh &&
    saved.access === current.access &&
    saved.expires === current.expires
  );
}

async function refreshAccess<C extends OauthCredential>(
  input: AccessInput<C>,
  current: C,
  key: string,
  started: number,
  at: Progress,
) {
  let release: ReturnType<RefreshGuard["reserve"]>;
  let failure: "denied" | "ambiguous" | undefined;
  function checkGeneration() {
    const latest = input.read();
    check(
      latest &&
        sameOauthGrant(latest, current) &&
        sameGeneration(latest, current),
      "OAuth grant changed.",
      "stale",
    );
  }
  try {
    await retry(() => endpoint(input.resource, input), input, at.cancel);
    live(at.cancel);
    if (input.guard) {
      at.stage = "token";
      release = await waitForRefresh(input.guard, key, at.cancel, "refresh");
      live(at.cancel);
      // A peer may have published a new generation while we resolved DNS or
      // waited. Even a non-rotating provider can have issued fresh access.
      const saved = input.read();
      check(
        saved && sameOauthGrant(saved, current),
        "OAuth grant changed.",
        "stale",
      );
      if (!sameGeneration(saved, current)) {
        check(
          text(saved.access) &&
            Number.isFinite(saved.expires) &&
            saved.expires! > (input.now ?? Date.now()),
          "OAuth grant changed.",
          "stale",
        );
        return saved.access;
      }
      at.beforeDispatch = checkGeneration;
    }
    const next = await exchange(
      current,
      { grant_type: "refresh_token", refresh_token: current.refresh! },
      input,
      at,
    );
    at.stage = "persist";
    checkGeneration();
    await input.write(next);
    spent.delete(key);
    return next.access!;
  } catch (error) {
    // A dispatched exchange is ambiguous and is never sent again.
    if (at.stage === "token" ? at.dispatched : at.rotated) {
      spent.add(key);
      failure = "ambiguous";
    }
    if (
      error instanceof McpOauthError &&
      ["denied", "mismatch"].includes(error.category) &&
      at.dispatched
    ) {
      blocked.add(key);
      failure = "denied";
    }
    const result = failed(at.stage, error, started);
    result.retryable =
      !failure &&
      (result.category === "unreadable" ||
        transient(error) ||
        result.category === "busy" ||
        result.category === "stale");
    throw result;
  } finally {
    release?.(failure);
  }
}
export async function ensureMcpOauthAccess<C extends OauthCredential>(
  input: AccessInput<C>,
): Promise<string> {
  const started = performance.now();
  let stage: OauthDiagnostic["stage"] = "validate";
  try {
    const cancel =
      input.shutdown && input.cancel
        ? AbortSignal.any([input.shutdown, input.cancel])
        : (input.shutdown ?? input.cancel);
    live(cancel);
    const current = input.read();
    check(
      current &&
        text(current.grantBinding) &&
        (current.type === "custom-oauth"
          ? verifiedCustomOauth(
              current,
              current.bot,
              current.name,
              input.resource,
            )
          : verifiedExecutorOauth(current, input.resource)),
      "Sign in again.",
    );
    const key = allowedIdentity(current);
    const usable = (c: OauthCredential) =>
      text(c.access) &&
      Number.isFinite(c.expires) &&
      c.expires! > (input.now ?? Date.now()) + (input.refreshBefore ?? 30000);
    let fallback = false;
    const join = async (flight: Flight) => {
      if (input.shutdown) flight.relays.add(input.shutdown);
      try {
        return await flight.promise;
      } catch (error) {
        // A cancelled owner sent nothing. Continue on this caller.
        if (error instanceof McpOauthError && error.category === "cancelled")
          return ensureMcpOauthAccess(input);
        // A preventive exchange can fail while the old access is still valid.
        // Don't replay a failed DNS check, the grant, or a denial.
        if (
          !(error instanceof McpOauthError) ||
          !transient(error) ||
          error.diagnostic?.stage === "dns" ||
          !usable(current)
        )
          throw error;
        fallback = true;
      }
    };
    const pending = flights.get(key);
    if (pending || usable(current)) {
      let refreshed = pending && (await join(pending));
      if (!refreshed) {
        stage = "dns";
        await retry(() => endpoint(input.resource, input), input, cancel);
        live(cancel);
        const late = flights.get(key);
        if (late) refreshed = await join(late);
        else if (input.guard)
          await waitForRefresh(input.guard, key, cancel, "read");
      }
      // Even if the flight disappeared during DNS, it may have rotated or
      // blocked the grant. Only use access verified in this caller's store.
      stage = "validate";
      const latest = input.read();
      check(
        latest && sameOauthGrant(latest, current),
        "OAuth grant changed.",
        "stale",
      );
      const access = currentMcpOauthAccess(latest, input.now, input.guard);
      if (refreshed)
        check(access === refreshed, "OAuth grant changed.", "stale");
      else if (fallback)
        check(
          latest.refresh === current.refresh &&
            access === current.access &&
            usable(latest),
          "OAuth grant changed.",
          "stale",
        );
      return access;
    }
    stage = "token";
    check(!spent.has(key), "Sign in again.", "ambiguous");
    const progress: Progress = {
      stage: "dns",
      rotated: false,
      cancel,
    };
    const flight: Flight = {
      progress,
      promise: refreshAccess(input, current, key, started, progress),
      relays: new Set(input.shutdown ? [input.shutdown] : []),
    };
    flights.set(key, flight);
    const done = () => {
      if (flights.get(key) === flight) flights.delete(key);
    };
    flight.promise.then(done, done);
    return await flight.promise;
  } catch (error) {
    throw failed(stage, error, started);
  }
}
