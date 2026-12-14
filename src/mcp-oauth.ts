// Adapted from pi-bot's src/mcp-oauth.ts.
// Copyright (c) 2026 ForgeZ, MIT License.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { LocalPageError, publicAddress, type LookupHost } from "./web/local.js";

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
  constructor(
    message?: string,
    readonly category = "invalid",
  ) {
    super(message);
  }
}
class TransportError extends McpOauthError {
  constructor(
    category: "timeout" | "network",
    readonly sent: boolean,
  ) {
    super("Executor request failed. Try again.", category);
  }
}
class HttpError extends McpOauthError {
  constructor(status: number) {
    super(
      "Executor sign-in could not be verified.",
      [502, 503, 504].includes(status) ? "unavailable" : "denied",
    );
  }
}
export interface OauthOptions {
  fetchImpl?: typeof fetch;
  lookupHost?: LookupHost;
  now?: number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export interface McpOauthCredential {
  type: "oauth";
  executorUrl: string;
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  issuer: string;
  pending?: { state: string; verifier: string; createdAt: number };
  access?: string;
  refresh?: string;
  expires?: number;
  connectionId?: string;
  organizationId?: string;
  mode?: string;
  grantBinding?: string;
}

function check(
  condition: unknown,
  message = "Executor sign-in could not be verified.",
  category?: string,
): asserts condition {
  if (!condition) throw new McpOauthError(message, category);
}
function text(value: unknown): value is string {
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
  const address = await publicAddress(url, options.lookupHost, signal).catch(
    (error) => {
      if (error instanceof LocalPageError) return undefined;
      throw new TransportError(signal.aborted ? "timeout" : "network", false);
    },
  );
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
) {
  try {
    return await step();
  } catch (error) {
    if (!transient(error)) throw error;
  }
  await (options.delay ?? pause)(30000, cancel);
  live(cancel);
  return step();
}
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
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
  check(!cancel?.aborted, "Executor refresh stopped.", "cancelled");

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
async function send(
  target: unknown,
  options: OauthOptions,
  body?: URLSearchParams | string,
  bearer?: string,
) {
  const signal = AbortSignal.timeout(15000);
  const { url, address } = await endpoint(target, options, signal);
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    headers: {
      accept: "application/json",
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
    throw new TransportError(signal.aborted ? "timeout" : "network", true);
  }
}
async function json(response: Response) {
  if (!response.ok) throw new HttpError(response.status);
  return record(await response.json().catch(() => undefined));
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
  const { url: authorize } = await endpoint(as.authorization_endpoint, options);
  const { url: token } = await endpoint(as.token_endpoint, options);
  const registration = await json(
    await send(
      as.registration_endpoint,
      options,
      JSON.stringify({
        client_name: "Fio",
        redirect_uris: [MCP_OAUTH_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "native",
        scope,
      }),
    ),
  );
  const clientId = registration.client_id;
  check(text(clientId));
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: MCP_OAUTH_REDIRECT_URI,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    resource,
    scope,
  }))
    authorize.searchParams.set(key, value);
  const credential: McpOauthCredential = {
    type: "oauth",
    clientId,
    executorUrl,
    resource,
    issuer: issuer.href,
    tokenEndpoint: token.href,
    pending: { state, verifier, createdAt: options.now ?? Date.now() },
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

interface Progress {
  stage: OauthDiagnostic["stage"];
  rotated: boolean;
}
async function exchange(
  c: McpOauthCredential,
  fields: Record<string, string>,
  options: OauthOptions,
  at: Progress = { stage: "token", rotated: false },
): Promise<McpOauthCredential> {
  at.stage = "token";
  const form = new URLSearchParams({
    ...fields,
    client_id: c.clientId,
    resource: c.resource,
  });
  const tokens = await json(await send(c.tokenEndpoint, options, form));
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
    "Executor did not return usable access and refresh tokens.",
  );
  const who = new URL(c.executorUrl);
  who.pathname += "/whoami";
  at.stage = "whoami";
  at.rotated = fields.grant_type === "refresh_token" && refresh !== c.refresh;
  // The issuer may already have consumed the old refresh token. Retry only
  // the read-only identity check, never the token exchange or the task.
  const verify = async () =>
    json(await send(who.href, options, undefined, access));
  const data = await (fields.grant_type === "refresh_token"
    ? retry(verify, options)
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
  const next = {
    ...c,
    access,
    refresh,
    expires: (options.now ?? Date.now()) + ttl * 1000,
    connectionId,
    organizationId,
    mode,
    grantBinding: c.grantBinding ?? randomBytes(16).toString("hex"),
  };
  delete next.pending;
  return next;
}
export async function completeOauthPaste(
  c: McpOauthCredential,
  input: string,
  options: OauthOptions = {},
) {
  const pending = c.pending;
  const age = (options.now ?? Date.now()) - (pending?.createdAt ?? 0);
  const value = input.trim();
  check(
    pending &&
      age >= 0 &&
      age < 900000 &&
      value.startsWith(MCP_OAUTH_REDIRECT_URI + "?") &&
      !value.includes("#") &&
      URL.canParse(value),
    "Paste the full redirect URL from the latest sign-in.",
  );
  const query = new URL(value).searchParams;
  const code = query.get("code");
  const state = Buffer.from(query.get("state") ?? "");
  const expected = Buffer.from(pending.state);
  check(
    ["state", "code", "iss"].every((k) => query.getAll(k).length <= 1) &&
      text(code) &&
      code.length <= 512 &&
      !query.has("error") &&
      state.length === expected.length &&
      timingSafeEqual(expected, state) &&
      (!query.has("iss") || https(query.get("iss"))?.href === c.issuer),
    "The callback does not match this sign-in.",
  );
  return exchange(
    c,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: MCP_OAUTH_REDIRECT_URI,
      code_verifier: pending.verifier,
    },
    options,
  );
}

type AccessInput = OauthOptions & {
  resource: string;
  read: () => McpOauthCredential | undefined;
  write: (value: McpOauthCredential) => void | Promise<void>;
  /** Refresh when the access token expires within this many ms. */
  refreshBefore?: number;
  /** Abandons a refresh that has not sent its token request yet. */
  cancel?: AbortSignal;
};
// One refresh per identity and token generation, shared by chats, schedules
// and timers.
const flights = new Map<string, Promise<string>>();
// Refresh tokens that may have been consumed without the result being saved.
const spent = new Set<string>();
// Grants the issuer denied or changed: their access tokens are not used.
const blocked = new Set<string>();
const identity = (c: McpOauthCredential, resource: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        c.grantBinding,
        resource,
        c.organizationId,
        c.mode,
        c.connectionId,
        c.refresh,
      ]),
    )
    .digest("hex");
function failed(
  stage: OauthDiagnostic["stage"],
  error: unknown,
  started: number,
) {
  const result =
    error instanceof McpOauthError
      ? error
      : new McpOauthError("Sign in to Executor again.");
  result.diagnostic ??= {
    stage,
    category: result.category,
    ms: Math.round(performance.now() - started),
  };
  return result;
}
async function refreshAccess(
  input: AccessInput,
  current: McpOauthCredential,
  key: string,
  started: number,
) {
  const at: Progress = { stage: "dns", rotated: false };
  try {
    await retry(() => endpoint(input.resource, input), input, input.cancel);
    live(input.cancel);
    const next = await exchange(
      current,
      { grant_type: "refresh_token", refresh_token: current.refresh! },
      input,
      at,
    );
    at.stage = "persist";
    const latest = input.read();
    check(
      latest && identity(latest, input.resource) === key,
      "Sign in to Executor again.",
      "stale",
    );
    await input.write(next);
    spent.delete(key);
    return next.access!;
  } catch (error) {
    // A dispatched exchange is ambiguous and is never sent again.
    if (
      at.stage === "token"
        ? !(error instanceof TransportError && !error.sent)
        : at.rotated
    )
      spent.add(key);
    if (
      error instanceof McpOauthError &&
      ["denied", "mismatch"].includes(error.category) &&
      at.stage !== "dns"
    )
      blocked.add(key);
    throw failed(at.stage, error, started);
  }
}
export async function ensureMcpOauthAccess(
  input: AccessInput,
): Promise<string> {
  const started = performance.now();
  let stage: OauthDiagnostic["stage"] = "validate";
  try {
    const current = input.read();
    check(
      current &&
        text(current.grantBinding) &&
        verifiedExecutorOauth(current, input.resource),
      "Sign in to Executor again.",
    );
    const key = identity(current, input.resource);
    check(!blocked.has(key), "Sign in to Executor again.", "denied");
    const pending = flights.get(key);
    const usable = () =>
      text(current.access) &&
      Number.isFinite(current.expires) &&
      current.expires! >
        (input.now ?? Date.now()) + (input.refreshBefore ?? 30000);
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        // A stopped background refresh sent nothing; continue on this caller.
        if (error instanceof McpOauthError && error.category === "cancelled")
          return ensureMcpOauthAccess(input);
        // A preventive exchange can fail while the old access is still valid.
        // Don't replay a failed DNS check, the grant, or a denial.
        if (
          !(error instanceof McpOauthError) ||
          !transient(error) ||
          error.diagnostic?.stage === "dns" ||
          !usable()
        )
          throw error;
        const latest = input.read();
        check(
          latest &&
            identity(latest, input.resource) === key &&
            latest.access === current.access,
        );
      }
    }
    if (usable()) {
      stage = "dns";
      await retry(() => endpoint(input.resource, input), input);
      return current.access!;
    }
    stage = "token";
    check(!spent.has(key), "Sign in to Executor again.", "ambiguous");
    const flight = refreshAccess(input, current, key, started);
    flights.set(key, flight);
    const done = () => {
      if (flights.get(key) === flight) flights.delete(key);
    };
    flight.then(done, done);
    return await flight;
  } catch (error) {
    throw failed(stage, error, started);
  }
}
