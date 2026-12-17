import assert from "node:assert/strict";
import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { A2aClient, validateAgentCard } from "../src/a2a/client.js";
import {
  A2aError,
  a2aEgressAddress,
  type A2aTransport,
} from "../src/a2a/egress.js";
import type { A2aPeerConfig } from "../src/config.js";

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];

async function startFakeA2aServer(
  handler: (
    req: IncomingMessage,
    body: string,
    res: ServerResponse,
  ) => void | Promise<void>,
) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      void Promise.resolve(handler(req, body, res)).catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  // Routes verified public HTTPS requests to our local fake A2A HTTP server.
  const transport: A2aTransport = ({ url, method, headers, body, signal }) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: url.pathname + url.search,
          method,
          signal,
          headers: {
            ...headers,
            "x-test-host": url.host,
            ...(body !== undefined
              ? { "Content-Length": String(Buffer.byteLength(body)) }
              : {}),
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

  return {
    transport,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const PEER: A2aPeerConfig = {
  name: "researcher",
  cardUrl: "https://researcher.example/.well-known/agent-card.json",
  endpoint: "https://researcher.example/a2a",
  tokenEnv: "A2A_RESEARCHER_TOKEN",
};

function validCard(endpoint = PEER.endpoint) {
  return {
    name: "Researcher",
    description: "Fake A2A 1.0 peer",
    version: "1.0.0",
    supportedInterfaces: [
      {
        url: endpoint,
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ],
  };
}

test("strict egress rejects non-HTTPS, custom ports, private IPs, and metadata hosts", async () => {
  for (const bad of [
    "http://researcher.example/a2a",
    "https://researcher.example:8443/a2a",
    "https://user:pass@researcher.example/a2a",
    "https://researcher.example/a2a?foo=1",
    "https://researcher.example/a2a#frag",
    "https://127.0.0.1/a2a",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/a2a",
    "https://localhost/a2a",
    "https://peer.internal/a2a",
  ]) {
    await assert.rejects(
      () => a2aEgressAddress(new URL(bad), PUBLIC_DNS),
      A2aError,
      bad,
    );
  }
  await assert.rejects(
    () =>
      a2aEgressAddress(new URL("https://researcher.example/a2a"), async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    A2aError,
  );
  const ip = await a2aEgressAddress(
    new URL("https://researcher.example/a2a"),
    PUBLIC_DNS,
  );
  assert.equal(ip, "93.184.216.34");
});

test("private/tailnet allowlisting permits 100.64.0.0/10 and LAN IPs while always blocking 169.254.0.0/16 metadata", async () => {
  const tailnetUrl = new URL("https://agent.forgez.me/a2a");
  const tailnetDns = async () => [{ address: "100.100.10.5", family: 4 }];
  const lanDns = async () => [{ address: "10.0.1.25", family: 4 }];
  const dockerDns = async () => [{ address: "172.18.0.4", family: 4 }];
  const metadataDns = async () => [{ address: "169.254.169.254", family: 4 }];
  const loopbackDns = async () => [{ address: "127.0.0.1", family: 4 }];
  const mixedDns = async () => [
    { address: "100.100.10.5", family: 4 },
    { address: "169.254.169.254", family: 4 },
  ];

  // Blocked by default without privateHosts / allowPrivate.
  await assert.rejects(
    () => a2aEgressAddress(tailnetUrl, tailnetDns),
    A2aError,
  );

  // Allowed via a2a.private_hosts for Tailscale CGNAT and private LAN/Docker IPs.
  assert.equal(
    await a2aEgressAddress(tailnetUrl, tailnetDns, undefined, {
      privateHosts: ["agent.forgez.me"],
    }),
    "100.100.10.5",
  );
  assert.equal(
    await a2aEgressAddress(tailnetUrl, lanDns, undefined, {
      privateHosts: ["agent.forgez.me"],
    }),
    "10.0.1.25",
  );
  assert.equal(
    await a2aEgressAddress(tailnetUrl, dockerDns, undefined, {
      allowPrivate: true,
    }),
    "172.18.0.4",
  );

  // Non-matching private_hosts still reject tailnet IPs.
  await assert.rejects(
    () =>
      a2aEgressAddress(tailnetUrl, tailnetDns, undefined, {
        privateHosts: ["other.forgez.me"],
      }),
    A2aError,
  );

  // Link-local / cloud metadata (169.254.0.0/16) and loopback DNS are ALWAYS denied,
  // even when privateHosts or allowPrivate is enabled.
  for (const dns of [metadataDns, loopbackDns, mixedDns]) {
    await assert.rejects(
      () =>
        a2aEgressAddress(tailnetUrl, dns, undefined, {
          privateHosts: ["agent.forgez.me"],
          allowPrivate: true,
        }),
      A2aError,
    );
  }
  await assert.rejects(
    () =>
      a2aEgressAddress(
        new URL("https://169.254.169.254/latest/meta-data"),
        metadataDns,
        undefined,
        { allowPrivate: true },
      ),
    A2aError,
  );
});

test("http://127.0.0.1:<port> works end-to-end with defaultA2aTransport when allow_private is true and still blocks redirects", async (t) => {
  let redirect = false;
  let baseUrl = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      if (redirect) {
        res.writeHead(302, { Location: `${baseUrl}/other` });
        res.end();
        return;
      }
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(validCard(`${baseUrl}/a2a`)));
        return;
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            message: {
              role: "ROLE_AGENT",
              parts: [{ text: "local-dev-ok" }],
              contextId: "ctx-local",
            },
          },
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  const client = new A2aClient();
  const localPeer: A2aPeerConfig = {
    name: "localdev",
    cardUrl: `${baseUrl}/.well-known/agent-card.json`,
    endpoint: `${baseUrl}/a2a`,
    tokenEnv: "A2A_LOCAL_TOKEN",
    allowPrivate: true,
  };

  // Without allowPrivate, http://127.0.0.1:<port> is rejected.
  await assert.rejects(
    () =>
      client.call({
        peer: { ...localPeer, allowPrivate: false },
        token: "dev-tok",
        message: "hi",
      }),
    A2aError,
  );

  // With allowPrivate: true, real defaultA2aTransport reaches http://127.0.0.1:<port>.
  const ok = await client.call({
    peer: localPeer,
    token: "dev-tok",
    message: "hi",
  });
  assert.equal(ok.text, "local-dev-ok");

  // Redirects remain rejected even on allowPrivate local dev peers.
  redirect = true;
  await assert.rejects(
    () =>
      client.call({
        peer: localPeer,
        token: "dev-tok",
        message: "hi again",
      }),
    /redirects are not allowed/i,
  );
});

test("Agent Card validation requires matching JSONRPC 1.0 endpoint", () => {
  const endpoint = new URL(PEER.endpoint);
  validateAgentCard(validCard(), endpoint);
  assert.throws(
    () => validateAgentCard(validCard("https://other.example/a2a"), endpoint),
    A2aError,
  );
  assert.throws(
    () =>
      validateAgentCard(
        {
          name: "BadBinding",
          supportedInterfaces: [
            {
              url: PEER.endpoint,
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
            },
          ],
        },
        endpoint,
      ),
    A2aError,
  );
  assert.throws(
    () =>
      validateAgentCard(
        {
          name: "OldVersion",
          supportedInterfaces: [
            {
              url: PEER.endpoint,
              protocolBinding: "JSONRPC",
              protocolVersion: "0.3",
            },
          ],
        },
        endpoint,
      ),
    A2aError,
  );
});

test("A2aClient rejects 3xx redirects on both Agent Card and JSON-RPC endpoint", async (t) => {
  let redirectRpc = false;
  const fake = await startFakeA2aServer((req, _body, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      if (!redirectRpc) {
        res.writeHead(302, { Location: "https://evil.example/card.json" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(validCard()));
      return;
    }
    res.writeHead(307, { Location: "https://evil.example/a2a" });
    res.end();
  });
  t.after(() => fake.close());

  const client = new A2aClient({
    transport: fake.transport,
    lookupHost: PUBLIC_DNS,
  });

  await assert.rejects(
    () => client.call({ peer: PEER, token: "tok-123", message: "hello" }),
    /redirects are not allowed/i,
  );

  redirectRpc = true;
  await assert.rejects(
    () => client.call({ peer: PEER, token: "tok-123", message: "hello" }),
    /redirects are not allowed/i,
  );
});

test("A2aClient sends same-origin card auth only on 401 and never sends token to cross-origin card", async (t) => {
  const cardAuthHeaders: Array<string | undefined> = [];
  const fake = await startFakeA2aServer((req, body, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      cardAuthHeaders.push(req.headers.authorization);
      if (
        req.headers["x-test-host"] === "researcher.example" &&
        !req.headers.authorization
      ) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.headers["x-test-host"] === "cards.example") {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(validCard()));
      return;
    }
    const rpc = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          message: {
            role: "ROLE_AGENT",
            parts: [{ text: "ok" }],
            contextId: "ctx-1",
          },
        },
      }),
    );
  });
  t.after(() => fake.close());

  const client = new A2aClient({
    transport: fake.transport,
    lookupHost: PUBLIC_DNS,
  });

  // Same-origin card retries once with Bearer token after 401.
  const res = await client.call({
    peer: PEER,
    token: "secret-peer-tok",
    message: "ping",
  });
  assert.equal(res.text, "ok");
  assert.deepEqual(cardAuthHeaders, [undefined, "Bearer secret-peer-tok"]);

  // Cross-origin card gets 401 and must NOT be retried with the peer token.
  cardAuthHeaders.length = 0;
  await assert.rejects(
    () =>
      client.call({
        peer: {
          ...PEER,
          cardUrl: "https://cards.example/.well-known/agent-card.json",
        },
        token: "secret-peer-tok",
        message: "ping",
      }),
    /HTTP 401/,
  );
  assert.deepEqual(cardAuthHeaders, [undefined]);
});

test("A2aClient supports blocking SendMessage, bounded GetTask polling, and input_required", async (t) => {
  const seenMethods: string[] = [];
  let pollCount = 0;
  let cardFetches = 0;

  const fake = await startFakeA2aServer((req, body, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      cardFetches++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(validCard()));
      return;
    }
    assert.equal(req.headers["a2a-version"], "1.0");
    assert.equal(req.headers.authorization, "Bearer tok-abc");
    const rpc = JSON.parse(body);
    seenMethods.push(rpc.method);

    if (rpc.method === "SendMessage") {
      assert.equal(rpc.params.configuration.returnImmediately, false);
      const text = rpc.params.message.parts[0].text as string;
      if (text === "poll-me") {
        pollCount = 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              task: {
                id: "task-poll-1",
                contextId: "remote-ctx-poll",
                status: { state: "TASK_STATE_SUBMITTED" },
              },
            },
          }),
        );
        return;
      }
      if (text === "need-input") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              task: {
                id: "task-input-1",
                contextId: "remote-ctx-input",
                status: {
                  state: "TASK_STATE_INPUT_REQUIRED",
                  message: {
                    role: "ROLE_AGENT",
                    parts: [{ text: "Which region?" }],
                  },
                },
              },
            },
          }),
        );
        return;
      }
      if (text === "never-done") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              task: {
                id: "task-stuck",
                contextId: "remote-ctx-stuck",
                status: { state: "TASK_STATE_WORKING" },
              },
            },
          }),
        );
        return;
      }
    }

    if (rpc.method === "GetTask") {
      if (rpc.params.id === "task-stuck") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              id: "task-stuck",
              contextId: "remote-ctx-stuck",
              status: { state: "TASK_STATE_WORKING" },
            },
          }),
        );
        return;
      }
      pollCount++;
      const state =
        pollCount < 2 ? "TASK_STATE_WORKING" : "TASK_STATE_COMPLETED";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            id: "task-poll-1",
            contextId: "remote-ctx-poll",
            status: { state },
            ...(state === "TASK_STATE_COMPLETED"
              ? {
                  artifacts: [{ parts: [{ text: "Final polled answer" }] }],
                }
              : {}),
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });
  t.after(() => fake.close());

  const client = new A2aClient({
    transport: fake.transport,
    lookupHost: PUBLIC_DNS,
    pollIntervalMs: 5,
    maxPollAttempts: 3,
  });

  const polled = await client.call({
    peer: PEER,
    token: "tok-abc",
    message: "poll-me",
  });
  assert.equal(polled.status, "completed");
  assert.equal(polled.text, "Final polled answer");
  assert.equal(polled.contextId, "remote-ctx-poll");
  assert.deepEqual(seenMethods, ["SendMessage", "GetTask", "GetTask"]);

  const inputReq = await client.call({
    peer: PEER,
    token: "tok-abc",
    message: "need-input",
  });
  assert.equal(inputReq.status, "input_required");
  assert.equal(inputReq.text, "Which region?");
  assert.equal(inputReq.contextId, "remote-ctx-input");

  // Agent Card should have been cached across calls.
  assert.equal(cardFetches, 1);

  // Bounded polling stops after maxPollAttempts.
  await assert.rejects(
    () =>
      client.call({
        peer: PEER,
        token: "tok-abc",
        message: "never-done",
      }),
    /did not finish within the polling limit/i,
  );
});

test("A2aClient sends CancelTask on local cancellation during polling", async (t) => {
  const canceledIds: string[] = [];
  let pollStarted!: () => void;
  const polling = new Promise<void>((resolve) => {
    pollStarted = resolve;
  });

  const fake = await startFakeA2aServer((req, body, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(validCard()));
      return;
    }
    const rpc = JSON.parse(body);
    if (rpc.method === "SendMessage") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            task: {
              id: "task-cancel-99",
              contextId: "ctx-cancel",
              status: { state: "TASK_STATE_WORKING" },
            },
          },
        }),
      );
      return;
    }
    if (rpc.method === "CancelTask") {
      canceledIds.push(rpc.params.id as string);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            id: rpc.params.id,
            status: { state: "TASK_STATE_CANCELED" },
          },
        }),
      );
      return;
    }
    pollStarted();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          id: "task-cancel-99",
          status: { state: "TASK_STATE_WORKING" },
        },
      }),
    );
  });
  t.after(() => fake.close());

  const client = new A2aClient({
    transport: fake.transport,
    lookupHost: PUBLIC_DNS,
    pollIntervalMs: 5,
    maxPollAttempts: 100,
  });

  const controller = new AbortController();
  const pending = client.call({
    peer: PEER,
    token: "tok-cancel",
    message: "slow-job",
    signal: controller.signal,
  });
  await polling;
  controller.abort();

  await assert.rejects(() => pending, /cancelled/i);
  assert.deepEqual(canceledIds, ["task-cancel-99"]);
});
