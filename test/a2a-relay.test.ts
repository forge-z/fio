import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { A2aClient } from "../src/a2a/client.js";
import type { A2aTransport } from "../src/a2a/egress.js";
import { a2aServerSpec, startA2a } from "../src/a2a/server.js";
import { a2aTurnAllowed, invokeA2aPeer } from "../src/a2a/tool.js";
import { runtimeServers, sessionServers } from "../src/agents/mcp.js";
import type { InboundMessage } from "../src/channels/channel.js";
import { agentEnv, parseConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { newRef, saveSecrets } from "../src/secrets.js";
import { Store } from "../src/store.js";
import { FAKE_AGENT, FakeChannel, TSX, withDir } from "./helpers.js";

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];
const A2A_BRIDGE = fileURLToPath(
  new URL("../src/a2a/mcp-server.ts", import.meta.url),
);

async function startFakeA2a(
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

test("fio.yaml parses a2a.peers and per-bot a2a_peers, and strips peer tokens from agent and MCP envs", async () => {
  await withDir("fio-a2a-cfg-", async (dir) => {
    const savedRef = newRef("a2a");
    saveSecrets(dir, new Map([[savedRef, "saved-secret-token-value"]]));

    const yaml = `
a2a:
  peers:
    researcher:
      card_url: https://researcher.example/.well-known/agent-card.json
      endpoint: https://researcher.example/a2a
      token_env: A2A_RESEARCHER_TOKEN
    reviewer:
      card_url: https://reviewer.example/.well-known/agent-card.json
      endpoint: https://reviewer.example/a2a
      token_env: ${savedRef}
bots:
  - name: desk
    channel:
      type: telegram
      token_env: TELEGRAM_BOT_TOKEN
      allowed_user_ids: [42]
    agent:
      command: node
      args: ["agent.js"]
      env:
        SAFE_VAR: ok
        LEAK_DIRECT: \${A2A_RESEARCHER_TOKEN}
        LEAK_ALIAS: \${ALIAS_RESEARCHER}
        LEAK_SAVED_ALIAS: \${ALIAS_SAVED}
    a2a_peers: [researcher, reviewer]
`;
    const env = {
      PATH: process.env.PATH,
      TELEGRAM_BOT_TOKEN: "12345:telegram",
      A2A_RESEARCHER_TOKEN: "env-peer-secret",
      ALIAS_RESEARCHER: "env-peer-secret",
      ALIAS_SAVED: "saved-secret-token-value",
    };

    const config = parseConfig(yaml, { baseDir: dir, dataDir: dir, env });
    assert.deepEqual(config.bots[0].a2aPeers, ["researcher", "reviewer"]);
    assert.equal(
      config.a2a.peers.researcher.endpoint,
      "https://researcher.example/a2a",
    );
    assert.equal(config.a2a.peers.reviewer.tokenEnv, savedRef);

    // Peer tokens and value aliases must be stripped from agentEnv.
    const childEnv = agentEnv(config.bots[0], config.bots, env);
    assert.equal(childEnv.SAFE_VAR, "ok");
    assert.equal(childEnv.A2A_RESEARCHER_TOKEN, undefined);
    assert.equal(childEnv.LEAK_DIRECT, undefined);
    assert.equal(childEnv.LEAK_ALIAS, undefined);
    assert.equal(childEnv.LEAK_SAVED_ALIAS, undefined);

    // MCP servers must also reject references to A2A peer token variables.
    assert.throws(
      () =>
        sessionServers(
          [
            {
              name: "other",
              command: "node",
              args: [],
              env: { TOKEN: "${A2A_RESEARCHER_TOKEN}" },
            },
          ],
          {},
          env,
          config.bots[0].reservedTokenEnvs,
        ),
      /reserved credentials/i,
    );
    await assert.rejects(
      () =>
        runtimeServers(
          [
            {
              type: "http",
              name: "other-http",
              url: "https://tools.example/mcp",
              bearerEnv: "A2A_RESEARCHER_TOKEN",
              headersEnv: {},
            },
          ],
          { mcpCapabilities: { http: true } },
          env,
          dir,
          { reservedEnv: config.bots[0].reservedTokenEnvs },
        ),
      /reserved credentials/i,
    );
  });
});

test("fio.yaml rejects unknown a2a_peers, invalid peer URLs, and reserved fio-a2a MCP name", async () => {
  await withDir("fio-a2a-bad-", async (dir) => {
    assert.throws(
      () =>
        parseConfig(
          `
bots:
  - name: desk
    agent: { command: node }
    a2a_peers: [missing]
`,
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /unknown peer "missing"/i,
    );

    assert.throws(
      () =>
        parseConfig(
          `
a2a:
  peers:
    bad:
      card_url: http://insecure.example/card.json
      endpoint: https://ok.example:8443/a2a
      token_env: A2A_TOK
bots:
  - name: desk
    agent: { command: node }
`,
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /public HTTPS URL on port 443/i,
    );

    assert.throws(
      () =>
        parseConfig(
          `
bots:
  - name: desk
    agent: { command: node }
    mcp_servers:
      - name: fio-a2a
        command: node
`,
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /"fio-a2a" is reserved/i,
    );

    const priv = parseConfig(
      `
a2a:
  private_hosts: [agent.forgez.me, "peer.forgez.me"]
  peers:
    tailnet:
      card_url: https://agent.forgez.me/.well-known/agent-card.json
      endpoint: https://agent.forgez.me/a2a
      token_env: A2A_TAILNET_TOKEN
    localdev:
      card_url: http://127.0.0.1:8787/.well-known/agent-card.json
      endpoint: http://127.0.0.1:8787/a2a
      token_env: A2A_LOCAL_TOKEN
      allow_private: true
bots:
  - name: desk
    agent: { command: node }
    a2a_peers: [tailnet, localdev]
`,
      { baseDir: dir, dataDir: dir, env: {} },
    );
    assert.deepEqual(priv.a2a.privateHosts, [
      "agent.forgez.me",
      "peer.forgez.me",
    ]);
    assert.equal(priv.a2a.peers.localdev.allowPrivate, true);
    assert.equal(priv.a2a.peers.tailnet.allowPrivate, undefined);

    // Wildcards and raw IPs are rejected in a2a.private_hosts.
    assert.throws(
      () =>
        parseConfig(
          `
a2a:
  private_hosts: ["*.forgez.me"]
bots:
  - name: desk
    agent: { command: node }
`,
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /exact DNS hostnames/i,
    );

    // http://127.0.0.1:<port> without allow_private is rejected in config.
    assert.throws(
      () =>
        parseConfig(
          `
a2a:
  peers:
    localdev:
      card_url: http://127.0.0.1:8787/.well-known/agent-card.json
      endpoint: http://127.0.0.1:8787/a2a
      token_env: A2A_LOCAL_TOKEN
bots:
  - name: desk
    agent: { command: node }
`,
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /public HTTPS URL on port 443/i,
    );
  });
});

test("authenticated local MCP bridge exposes a2a_call, maps scoped conversation handles, and keeps tokens in relay", async () => {
  await withDir("fio-a2a-bridge-", async (dir) => {
    const savedRef = newRef("a2a");
    saveSecrets(dir, new Map([[savedRef, "relay-only-secret"]]));
    const store = new Store(join(dir, "fio.sqlite"));
    const receivedContexts: Array<string | undefined> = [];
    const fake = await startFakeA2a((req, body, res) => {
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: "Researcher",
            supportedInterfaces: [
              {
                url: "https://researcher.example/a2a",
                protocolBinding: "JSONRPC",
                protocolVersion: "1.0",
              },
            ],
          }),
        );
        return;
      }
      assert.equal(req.headers.authorization, "Bearer relay-only-secret");
      const rpc = JSON.parse(body);
      const ctx = rpc.params.message.contextId as string | undefined;
      receivedContexts.push(ctx);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            task: {
              id: "task-1",
              contextId: ctx ?? "remote-secret-context-42",
              status: { state: "TASK_STATE_COMPLETED" },
              artifacts: [
                {
                  parts: [
                    {
                      text: ctx ? `continued:${ctx}` : "first-reply",
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
    });
    const peer = {
      name: "researcher",
      cardUrl: "https://researcher.example/.well-known/agent-card.json",
      endpoint: "https://researcher.example/a2a",
      tokenEnv: savedRef,
    };
    const bridge = await startA2a(
      ["researcher"],
      ["--import", TSX, A2A_BRIDGE],
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      assert.equal(bridge.spec.name, "fio-a2a");
      assert.equal(bridge.spec.command, "/usr/bin/env");
      assert.equal(bridge.spec.args[0], "-i");
      assert.deepEqual(bridge.spec.env, []);
      assert.deepEqual(a2aServerSpec(["a.js"], "ep", "key").env, []);

      const transport = new StdioClientTransport({
        command: bridge.spec.command,
        args: bridge.spec.args,
        env: {},
      });
      await client.connect(transport);

      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((item) => item.name),
        ["a2a_call"],
      );

      // Outside an active turn grant, calls are rejected.
      const outside = await client.callTool({
        name: "a2a_call",
        arguments: { peer: "researcher", message: "hello" },
      });
      assert.equal(outside.isError, true);

      // Begin an authorized turn grant.
      const a2aClient = new A2aClient({
        transport: fake.transport,
        lookupHost: PUBLIC_DNS,
      });
      const peerMap = new Map([[peer.name, peer]]);
      bridge.tool.begin((input, signal) =>
        invokeA2aPeer({
          client: a2aClient,
          store,
          botName: "desk",
          chatKey: "42",
          dataDir: dir,
          env: {},
          peers: peerMap,
          now: () => 1000,
          input,
          signal,
        }),
      );

      // First call returns an opaque local handle, never the raw remote contextId.
      const first = await client.callTool({
        name: "a2a_call",
        arguments: { peer: "researcher", message: "hello" },
      });
      assert.equal(first.isError, false);
      const firstPayload = JSON.parse(
        (first.content as Array<{ text: string }>)[0].text,
      );
      assert.equal(firstPayload.peer, "researcher");
      assert.equal(firstPayload.status, "completed");
      assert.equal(firstPayload.text, "first-reply");
      assert.match(firstPayload.conversation, /^conv_[a-f0-9]{32}$/);
      assert.notEqual(firstPayload.conversation, "remote-secret-context-42");

      // Follow-up call with the opaque handle maps to remote-secret-context-42.
      const second = await client.callTool({
        name: "a2a_call",
        arguments: {
          peer: "researcher",
          message: "follow up",
          conversation: firstPayload.conversation,
        },
      });
      assert.equal(second.isError, false);
      const secondPayload = JSON.parse(
        (second.content as Array<{ text: string }>)[0].text,
      );
      assert.equal(secondPayload.conversation, firstPayload.conversation);
      assert.equal(secondPayload.text, "continued:remote-secret-context-42");
      assert.deepEqual(receivedContexts, [
        undefined,
        "remote-secret-context-42",
      ]);

      // Conversation handle scoping: rejected for another bot, chat, or peer.
      assert.equal(
        store.resolveA2aConversation(
          "other-bot",
          "42",
          "researcher",
          firstPayload.conversation,
          2000,
        ),
        undefined,
      );
      assert.equal(
        store.resolveA2aConversation(
          "desk",
          "99",
          "researcher",
          firstPayload.conversation,
          2000,
        ),
        undefined,
      );
      assert.equal(
        store.resolveA2aConversation(
          "desk",
          "42",
          "other-peer",
          firstPayload.conversation,
          2000,
        ),
        undefined,
      );
      assert.equal(
        store.resolveA2aConversation(
          "desk",
          "42",
          "researcher",
          firstPayload.conversation,
          2000,
        ),
        "remote-secret-context-42",
      );
    } finally {
      await client.close();
      bridge.close();
      await fake.close();
      store.close();
    }
  });
});

test("a2aTurnAllowed enforces authorized human chats across channels", () => {
  const tg: InboundMessage = {
    channel: "telegram",
    chatId: "42",
    senderId: "42",
    messageId: "m1",
    text: "hi",
  };
  assert.equal(
    a2aTurnAllowed(
      [tg],
      "42",
      undefined,
      (id) => id === "42",
      () => false,
    ),
    true,
  );
  assert.equal(
    a2aTurnAllowed(
      [tg],
      "42",
      undefined,
      () => false,
      () => false,
    ),
    false,
  );
  assert.equal(
    a2aTurnAllowed(
      [{ ...tg, callbackData: "btn" }],
      "42",
      undefined,
      () => true,
      () => false,
    ),
    false,
  );
  const wa: InboundMessage = {
    channel: "whatsapp",
    chatId: "user:1",
    senderId: "user:1",
    messageId: "m2",
    text: "hi",
  };
  assert.equal(
    a2aTurnAllowed(
      [wa],
      "user:1",
      undefined,
      () => false,
      (id) => id === "user:1",
    ),
    true,
  );
  assert.equal(
    a2aTurnAllowed(
      [wa],
      "user:1",
      undefined,
      () => false,
      () => false,
    ),
    false,
  );
});

test("Relay exposes fio-a2a on authorized human chats, omits it in crons, and sends CancelTask on /stop", async () => {
  await withDir("fio-a2a-relay-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const logFile = join(dir, "agent.jsonl");
    const channel = new FakeChannel("telegram");
    const yaml = `
a2a:
  peers:
    researcher:
      card_url: https://researcher.example/.well-known/agent-card.json
      endpoint: https://researcher.example/a2a
      token_env: A2A_RESEARCHER_TOKEN
bots:
  - name: desk
    channel:
      type: telegram
      token_env: TELEGRAM_BOT_TOKEN
      allowed_user_ids: [42]
    agent:
      command: ${JSON.stringify(process.execPath)}
      args: ["--import", ${JSON.stringify(TSX)}, ${JSON.stringify(FAKE_AGENT)}]
      env:
        FAKE_AGENT_LOG: ${JSON.stringify(logFile)}
    a2a_peers: [researcher]
`;
    const env = {
      ...process.env,
      TELEGRAM_BOT_TOKEN: "12345:tg",
      A2A_RESEARCHER_TOKEN: "peer-token-xyz",
    };
    const config = parseConfig(yaml, { baseDir: dir, dataDir: dir, env });

    const canceledIds: string[] = [];
    let pollStarted!: () => void;
    const polling = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });

    const fake = await startFakeA2a((req, body, res) => {
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: "Researcher",
            supportedInterfaces: [
              {
                url: "https://researcher.example/a2a",
                protocolBinding: "JSONRPC",
                protocolVersion: "1.0",
              },
            ],
          }),
        );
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
                id: "task-stop-77",
                contextId: "ctx-stop",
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
            id: "task-stop-77",
            status: { state: "TASK_STATE_WORKING" },
          },
        }),
      );
    });

    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      dataDir: dir,
      a2a: config.a2a,
      a2aClient: {
        transport: fake.transport,
        lookupHost: PUBLIC_DNS,
        pollIntervalMs: 5,
        maxPollAttempts: 200,
      },
      log: { info() {}, warn() {}, error() {} },
    });
    await relay.start();
    try {
      // 1. Authorized human chat gets fio-a2a in its MCP servers.
      await channel.push("hello", "42");
      await channel.waitFor(/reply 1 to: hello/);
      const logLines = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const newSession = logLines.find(
        (entry) => entry.method === "session/new",
      );
      assert.ok(newSession);
      assert.ok(
        (newSession.params.mcpServers as Array<{ name: string }>).some(
          (s) => s.name === "fio-a2a",
        ),
      );

      // 2. Scheduled cron session (no chat) NEVER gets fio-a2a.
      const sessions = (
        relay as unknown as {
          sessions: {
            mcpServers: (
              agent: unknown,
              chat?: unknown,
            ) => Promise<{ servers: Array<{ name: string }> }>;
          };
        }
      ).sessions;
      const chat = (
        relay as unknown as {
          chats: Map<
            string,
            {
              agent: unknown;
              a2a?: {
                tool: {
                  call: (
                    name: string,
                    args: unknown,
                  ) => Promise<{ isError: boolean }>;
                };
              };
            }
          >;
        }
      ).chats.get("42")!;
      const cronServers = await sessions.mcpServers(chat.agent, undefined);
      assert.ok(!cronServers.servers.some((s) => s.name === "fio-a2a"));

      // 3. /stop during an active turn aborts an in-flight a2a_call and triggers CancelTask.
      await channel.push("SLOW", "42");
      let callPromise: Promise<{ isError: boolean }> | undefined;
      for (let i = 0; i < 50; i++) {
        const attempt = chat.a2a!.tool.call("a2a_call", {
          peer: "researcher",
          message: "slow-task",
        });
        const result = await Promise.race([
          attempt,
          polling.then(() => "polling" as const),
        ]);
        if (result === "polling") {
          callPromise = attempt;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(callPromise, "a2a_call should have entered polling");
      await channel.push("/stop", "42");
      await channel.waitFor(/Stopped\./);
      const canceledResult = await callPromise;
      assert.equal(canceledResult.isError, true);
      for (let i = 0; i < 50 && !canceledIds.length; i++)
        await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(canceledIds, ["task-stop-77"]);
    } finally {
      await relay.stop();
      await fake.close();
      store.close();
    }
  });
});
