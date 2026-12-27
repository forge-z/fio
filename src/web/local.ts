import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Parser } from "htmlparser2";

export class LocalPageError extends Error {}

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(address, prefix);
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  reserved.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function isPublic(address: string) {
  if (isIP(address) === 4) return !reserved.check(address);
  return (
    isIP(address) === 6 &&
    !address.includes("%") &&
    globalV6.check(address, "ipv6") &&
    !reserved.check(address, "ipv6")
  );
}

export type LookupHost = (
  host: string,
) => Promise<Array<{ address: string; family?: number }>>;
const resolveHost: LookupHost = (host) => lookup(host + ".", { all: true });

export async function publicAddress(
  url: URL,
  lookupHost: LookupHost = resolveHost,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    (isIP(host)
      ? !isPublic(host)
      : !host.includes(".") ||
        host.includes("..") ||
        host.endsWith(".") ||
        /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host))
  )
    throw new LocalPageError(
      "Local extraction requires a public HTTP or HTTPS URL on a standard port",
    );
  if (isIP(host)) return host;
  return resolveAddress(host, lookupHost, signal, (answers) =>
    answers.every(({ address }) => isPublic(address)),
  );
}

async function resolveAddress(
  host: string,
  lookupHost: LookupHost,
  signal: AbortSignal | undefined,
  allowed: (answers: Awaited<ReturnType<LookupHost>>) => boolean,
) {
  // dns.lookup cannot be cancelled. Stop waiting on abort and discard late answers.
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    const addresses = await Promise.race([lookupHost(host), cancelled]);
    if (!addresses.length || !allowed(addresses))
      throw new LocalPageError("page does not resolve to a public IP address");
    return addresses[0].address;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

const privateV4 = new BlockList();
privateV4.addSubnet("10.0.0.0", 8);
privateV4.addSubnet("172.16.0.0", 12);
privateV4.addSubnet("192.168.0.0", 16);
privateV4.addSubnet("100.64.0.0", 10);
const privateV6 = new BlockList();
privateV6.addSubnet("fc00::", 7, "ipv6");

function isPrivateLan(address: string) {
  const family = isIP(address);
  return family === 4
    ? privateV4.check(address)
    : family === 6 &&
        !address.includes("%") &&
        privateV6.check(address, "ipv6");
}

export async function mcpNetworkAddress(
  url: URL,
  lookupHost: LookupHost = resolveHost,
  signal?: AbortSignal,
  privateHosts: readonly string[] = [],
) {
  signal?.throwIfAborted();
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    throw new LocalPageError("MCP OAuth requires HTTPS on the standard port");
  const host = url.hostname.toLowerCase();
  if (!privateHosts.some((entry) => entry.toLowerCase() === host))
    return publicAddress(url, lookupHost, signal);
  if (isIP(host) || host.includes(":") || /(^|\.)localhost$/.test(host))
    throw new LocalPageError("MCP OAuth requires a DNS hostname");
  return resolveAddress(
    host,
    lookupHost,
    signal,
    (answers) =>
      answers.every(({ address }) => isPublic(address)) ||
      answers.every(({ address }) => isPrivateLan(address)),
  );
}

export async function assertPublicNetworkUrl(
  url: URL,
  lookupHost = resolveHost,
  signal?: AbortSignal,
) {
  await publicAddress(url, lookupHost, signal);
}

export type LocalGet = (
  url: URL,
  signal: AbortSignal,
  address: string,
) => Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}>;

const getPublicPage: LocalGet = (url, signal, address) =>
  new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      url,
      {
        agent: false,
        signal,
        headers: {
          Accept: "text/html, application/xhtml+xml",
          "Accept-Encoding": "identity",
        },
        // Preserve the URL for Host and TLS while connecting only to the checked IP.
        lookup(_host, options, done) {
          const family = isIP(address);
          if (options.all) done(null, [{ address, family }]);
          else done(null, address, family);
        },
      },
      (res) =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          close: () => res.destroy(),
        }),
    );
    req.once("error", reject);
    req.end();
  });

// One checked, pinned request. The caller owns the response, including close();
// unlike extractLocalPage, this never follows a Location header.
export async function getPublicPageOnce(
  input: string,
  signal: AbortSignal,
  get: LocalGet = getPublicPage,
  lookupHost = resolveHost,
) {
  const url = new URL(input);
  const address = await publicAddress(url, lookupHost, signal);
  signal.throwIfAborted();
  return get(url, signal, address);
}

const ignore = new Set(
  "script style template noscript svg iframe nav footer header aside".split(
    " ",
  ),
);
const blocks = new Set(
  "div p li br h1 h2 h3 h4 h5 h6 section article main tr td th pre blockquote".split(
    " ",
  ),
);

async function readHtml(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
  maxChars: number,
) {
  let title = "",
    text = "",
    main = "";
  let depth = 0,
    skip = 0,
    inMain = 0,
    inTitle = false;
  function append(value: string) {
    if (inTitle) title += value;
    else if (inMain) main += value;
    else text += value;
  }
  const parser = new Parser({
    onopentag(name, attrs) {
      if (++depth > 256) throw new LocalPageError("page nesting too deep");
      if (
        skip ||
        ignore.has(name) ||
        Object.hasOwn(attrs, "hidden") ||
        attrs["aria-hidden"] === "true"
      ) {
        skip++;
        return;
      }
      if (name === "title") inTitle = true;
      if (name === "main" || name === "article") inMain++;
      if (blocks.has(name)) append("\n");
    },
    onclosetag(name) {
      depth--;
      if (skip) {
        skip--;
        return;
      }
      if (blocks.has(name)) append("\n");
      if (name === "main" || name === "article") inMain--;
      if (name === "title") inTitle = false;
    },
    ontext(value) {
      if (!skip) append(value);
    },
  });
  const decoder = new TextDecoder();
  let bytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new LocalPageError("response too large");
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  signal.throwIfAborted();
  parser.end(decoder.decode());
  return {
    title: title.replace(/\s+/g, " ").trim() || "Untitled page",
    text: (main.trim() || text)
      .replace(/[^\S\n]+/g, " ")
      .replace(/( ?\n)+ ?/g, "\n")
      .trim()
      .slice(0, maxChars),
  };
}

export async function extractLocalPage(
  input: string,
  signal: AbortSignal,
  maxBytes: number,
  maxChars: number,
  get: LocalGet = getPublicPage,
  lookupHost = resolveHost,
) {
  let url = new URL(input);
  for (let redirects = 0; ; redirects++) {
    url.hash = "";
    const address = await publicAddress(url, lookupHost, signal);
    signal.throwIfAborted();
    const response = await get(url, signal, address);
    try {
      signal.throwIfAborted();
      const { status, headers, body } = response;
      if ([301, 302, 303, 307, 308].includes(status)) {
        if (redirects >= 4 || !headers.location)
          throw new LocalPageError("page redirect failed");
        url = new URL(headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300)
        throw new LocalPageError(`page HTTP ${status}`);
      if (status === 204) return { url: url.href, title: "", text: "" };
      const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
      if (
        (type && type !== "text/html" && type !== "application/xhtml+xml") ||
        (headers["content-encoding"] ?? "identity").toLowerCase() !== "identity"
      )
        throw new LocalPageError("unsupported page content type or encoding");
      if (Number(headers["content-length"]) > maxBytes)
        throw new LocalPageError("response too large");
      return {
        url: url.href,
        ...(await readHtml(body, signal, maxBytes, maxChars)),
      };
    } finally {
      response.close();
    }
  }
}
