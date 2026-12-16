import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import {
  type CustomOauthCredential,
  type OauthOptions,
  McpOauthError,
  authorizationEndpoints,
  customHttps,
  customRedirectUri,
  json,
  registrationRequest,
  send,
  startPkce,
  text,
} from "./mcp-oauth.js";

type Login = OauthOptions & {
  resource: string;
  bot: string;
  name: string;
  clientId?: string;
  expectedRedirectUri?: string;
  expectedIssuer?: string;
};

function valid(condition: unknown): asserts condition {
  if (!condition) throw new McpOauthError("Invalid MCP OAuth metadata.");
}

// Commas separate both challenges and parameters, except in quoted strings.
function* challengeParts(header: string) {
  let start = 0;
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    if (quoted && header[i] === "\\") i++;
    else if (header[i] === '"') quoted = !quoted;
    else if (!quoted && header[i] === ",") {
      yield header.slice(start, i).trim();
      start = i + 1;
    }
  }
  valid(!quoted);
  yield header.slice(start).trim();
}

function bearerParameters(header: string) {
  let bearer: Map<string, string> | undefined;
  let inBearer = false;
  for (let part of challengeParts(header)) {
    if (!part) continue;
    // A name followed by '=' continues the preceding challenge.
    if (!/^[^\s=]+\s*=/.test(part)) {
      const [scheme] = part.split(/\s+/, 1);
      inBearer = scheme.toLowerCase() === "bearer";
      if (!inBearer) continue;
      valid(!bearer);
      bearer = new Map();
      part = part.slice(scheme.length).trim();
    }
    if (!inBearer || !bearer || !part) continue;
    const param = /^([^\s="]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))$/.exec(
      part,
    );
    valid(param);
    const name = param[1].toLowerCase();
    valid(!bearer.has(name));
    bearer.set(name, param[2]?.replace(/\\(.)/g, "$1") ?? param[3]);
  }
  return bearer;
}

async function discover(options: Login) {
  const { resource } = options;
  const probe = await send(
    resource,
    options,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "Fio", version: "0.1.0" },
      },
    }),
    { probe: true },
  );
  const url = new URL(resource);
  const bearer =
    probe.status === 401
      ? bearerParameters(probe.headers.get("www-authenticate") ?? "")
      : undefined;
  const target = bearer?.get("resource_metadata");
  const requested = bearer?.get("scope");
  valid(requested === undefined || requested.trim().length > 0);
  let response: Response;
  if (target !== undefined) {
    valid(customHttps(target)?.origin === url.origin);
    response = await send(target, options);
  } else {
    const root = url.origin + "/.well-known/oauth-protected-resource";
    const path = url.pathname.replace(/\/$/, "");
    response = await send(root + path, options);
    if (path && response.status === 404) response = await send(root, options);
  }
  const metadata = await json(response);
  valid(
    metadata.resource === resource &&
      Array.isArray(metadata.authorization_servers),
  );
  const issuer = metadata.authorization_servers[0];
  const base = customHttps(issuer);
  valid(text(issuer) && base && !issuer.includes("?"));
  const server = await json(
    await send(
      base.origin +
        "/.well-known/oauth-authorization-server" +
        base.pathname.replace(/\/$/, ""),
      options,
    ),
  );
  valid(
    server.issuer === issuer &&
      Array.isArray(server.code_challenge_methods_supported) &&
      server.code_challenge_methods_supported.includes("S256"),
  );
  for (const [field, required] of [
    ["token_endpoint_auth_methods_supported", "none"],
    ["grant_types_supported", "authorization_code"],
    ["grant_types_supported", "refresh_token"],
    ["response_types_supported", "code"],
  ]) {
    const values = server[field];
    valid(
      values === undefined ||
        (Array.isArray(values) && values.includes(required)),
    );
  }
  const requireIssuer = server.authorization_response_iss_parameter_supported;
  valid(requireIssuer === undefined || typeof requireIssuer === "boolean");
  const scopes = metadata.scopes_supported;
  valid(scopes === undefined || (Array.isArray(scopes) && scopes.every(text)));
  return {
    issuer,
    server,
    scope: requested ?? (scopes?.join(" ") || undefined),
    origin: base.origin,
    requireIssuer,
  };
}

export async function beginCustomOauthLogin(options: Login) {
  try {
    return await begin(options);
  } catch (error) {
    if (error instanceof ClientIdRequiredError) throw error;
    throw new McpOauthError(
      "Could not start sign-in. Check the HTTPS URL and ask the service if it supports MCP OAuth with S256.",
      error instanceof McpOauthError ? error.category : "invalid",
    );
  }
}

async function begin(options: Login) {
  valid(customHttps(options.resource) && !options.resource.includes("?"));
  const { bot, name, resource } = options;
  const { issuer, server, scope, origin, requireIssuer } =
    await discover(options);
  valid(
    options.expectedIssuer === undefined || options.expectedIssuer === issuer,
  );
  const redirectUri = customRedirectUri(issuer, requireIssuer);
  valid(
    options.expectedRedirectUri === undefined ||
      options.expectedRedirectUri === redirectUri,
  );
  const { authorize, token } = await authorizationEndpoints(
    server,
    origin,
    options,
  );
  const clientId =
    options.clientId ??
    (await register(
      server.registration_endpoint,
      issuer,
      origin,
      scope,
      redirectUri,
      options,
    ));
  valid(text(clientId));
  const credential: CustomOauthCredential = {
    type: "custom-oauth",
    bot,
    name,
    resource,
    issuer,
    tokenEndpoint: token.href,
    clientId,
    requireIssuer,
    pending: startPkce(
      authorize,
      clientId,
      resource,
      scope,
      options.now,
      redirectUri,
    ),
  };
  return { credential, url: authorize.href };
}

export class ClientIdRequiredError extends McpOauthError {
  constructor(
    readonly redirectUri: string,
    readonly issuer: string,
  ) {
    super(
      `Register a public OAuth client with redirect URI ${redirectUri} and enter its client ID.`,
    );
  }
}

async function register(
  target: unknown,
  issuer: string,
  origin: string,
  scope: string | undefined,
  redirectUri: string,
  options: Login,
) {
  if (target === undefined)
    throw new ClientIdRequiredError(redirectUri, issuer);
  valid(customHttps(target)?.origin === origin);
  const response = await send(
    target,
    options,
    registrationRequest(scope, redirectUri),
  );
  if ([400, 401, 403, 404, 405, 501].includes(response.status))
    throw new ClientIdRequiredError(redirectUri, issuer);
  const registration = await json(response);
  valid(
    registration.token_endpoint_auth_method === undefined ||
      registration.token_endpoint_auth_method === "none",
  );
  valid(registration.client_secret === undefined);
  const redirects = registration.redirect_uris;
  valid(
    redirects === undefined ||
      (Array.isArray(redirects) &&
        redirects.length === 1 &&
        redirects[0] === redirectUri),
  );
  const clientId = registration.client_id;
  valid(text(clientId));
  return clientId;
}

export { completeCustomOauthPaste } from "./mcp-oauth.js";
