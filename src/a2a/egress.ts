import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  LocalPageError,
  publicAddress,
  type LookupHost,
} from "../web/local.js";

export class A2aError extends Error {}

export interface A2aHttpRequest {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  address: string;
}

export interface A2aHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}

export type A2aTransport = (req: A2aHttpRequest) => Promise<A2aHttpResponse>;

export async function a2aEgressAddress(
  url: URL,
  lookupHost?: LookupHost,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new A2aError(
      "A2A requires a public HTTPS URL on port 443 without user info, query or fragment.",
    );
  try {
    return await publicAddress(url, lookupHost, signal);
  } catch (error) {
    if (error instanceof LocalPageError)
      throw new A2aError("A2A peer URL must resolve to a public IP address.");
    throw error;
  }
}

export const defaultA2aTransport: A2aTransport = ({
  url,
  method,
  headers,
  body,
  signal,
  address,
}) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method,
        agent: false,
        signal,
        servername: url.hostname,
        headers: {
          "Accept-Encoding": "identity",
          ...headers,
          ...(body !== undefined
            ? { "Content-Length": String(Buffer.byteLength(body)) }
            : {}),
        },
        // Preserve URL for Host and TLS SNI while connecting only to the verified IP.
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
    if (body !== undefined) req.write(body);
    req.end();
  });

async function readBoundedText(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new A2aError("A2A peer response too large.");
    chunks.push(Buffer.from(chunk));
  }
  signal.throwIfAborted();
  return Buffer.concat(chunks).toString("utf8");
}

export async function a2aHttpRequest(options: {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  transport?: A2aTransport;
  lookupHost?: LookupHost;
}): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const address = await a2aEgressAddress(
    options.url,
    options.lookupHost,
    signal,
  );
  signal.throwIfAborted();
  const transport = options.transport ?? defaultA2aTransport;
  let response: A2aHttpResponse;
  try {
    response = await transport({
      url: options.url,
      method: options.method,
      headers: options.headers,
      body: options.body,
      signal,
      address,
    });
  } catch (err) {
    if (options.signal?.aborted) throw new A2aError("A2A call cancelled.");
    if (timeout.aborted) throw new A2aError("A2A peer request timed out.");
    throw err;
  }
  try {
    if (options.signal?.aborted) throw new A2aError("A2A call cancelled.");
    if (timeout.aborted) throw new A2aError("A2A peer request timed out.");
    const { status, headers, body } = response;
    if (status >= 300 && status < 400)
      throw new A2aError("A2A peer redirected; redirects are not allowed.");
    const encoding = (headers["content-encoding"] ?? "identity").toLowerCase();
    if (encoding !== "identity")
      throw new A2aError("A2A peer used an unsupported content encoding.");
    if (Number(headers["content-length"]) > options.maxBytes)
      throw new A2aError("A2A peer response too large.");
    const text = await readBoundedText(body, signal, options.maxBytes);
    return { status, headers, text };
  } catch (err) {
    if (options.signal?.aborted) throw new A2aError("A2A call cancelled.");
    if (timeout.aborted) throw new A2aError("A2A peer request timed out.");
    throw err;
  } finally {
    response.close();
  }
}
