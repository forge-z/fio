import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { A2aClient } from "../src/a2a/client.js";
import { InboundTasks, RpcError } from "../src/a2a/tasks.js";
import { agentEnv, inspectConfig, parseConfig } from "../src/config.js";
import { requestRestart } from "../src/restart.js";
import { newRef, saveSecrets } from "../src/secrets.js";
import { FAKE_AGENT, TSX, withDir } from "./helpers.js";

function serve(publicUrl = "https://relay.example/a2a") {
  return {
    bot: "inbound",
    public_url: publicUrl,
    skill_description: "Public documentation",
    allow: { reader: { token_env: "INBOUND_READER_TOKEN" } },
  };
}

test("inbound configuration is opt-in, validates the target and reserves its token", async () => {
  await withDir("fio-a2a-config-", async (baseDir) => {
    const env = {
      INBOUND_READER_TOKEN: "reader-test",
      INBOUND_READER_TOKEN_FILE: "/somewhere",
      ALIAS: "reader-test",
    };
    const bots = [
      {
        name: "inbound",
        agent: {
          command: "unused",
          env: {
            COPY_TOKEN: "${INBOUND_READER_TOKEN}",
            COPY_ALIAS: "${ALIAS}",
            INBOUND_READER_TOKEN_FILE: "${INBOUND_READER_TOKEN_FILE}",
            KEEP: "safe",
          },
        },
      },
    ];
    const options = { baseDir, env };
    assert.equal(
      parseConfig(JSON.stringify({ bots }), options).a2a.serve,
      undefined,
    );
    const yaml = (a2aServe: unknown, botList: unknown = bots) =>
      JSON.stringify({ bots: botList, a2a: { serve: a2aServe } });
    const config = parseConfig(yaml(serve()), options);
    assert.deepEqual(config.a2a.serve?.bind, { host: "127.0.0.1", port: 9900 });
    assert.equal(config.bots[0]!.channel, undefined);
    assert.deepEqual(agentEnv(config.bots[0]!, config.bots, env), {
      KEEP: "safe",
    });
    assert.throws(
      () => parseConfig(yaml({ ...serve(), bot: "missing" }), options),
      /enabled bot/,
    );
    assert.throws(
      () => parseConfig(yaml({ ...serve(), bind: "127.0.0.1:0" }), options),
      /host:port/,
    );
    assert.throws(
      () =>
        parseConfig(
          yaml({
            ...serve(),
            public_url: "https://me:secret@relay.example/a2a",
          }),
          options,
        ),
      /public_url/,
    );
    assert.throws(
      () => parseConfig(yaml({ ...serve(), allow: {} }), options),
      /non-empty map/,
    );
    const withMcp = inspectConfig(
      yaml(serve(), [
        {
          ...bots[0],
          mcp_servers: [
            {
              name: "private",
              command: "unused",
              env: { COPY: "${ALIAS}" },
            },
          ],
        },
      ]),
      options,
    );
    assert.match(
      withMcp.errors.flat().join("\n"),
      /cannot reference channel token variables/,
    );
  });
});

test("task store serializes context turns, deduplicates by peer and expires terminal state", async () => {
  let now = Date.now();
  const running = new Map<string, (value: string) => void>();
  const tasks = new InboundTasks(
    (text, signal) => {
      return new Promise<string>((resolve, reject) => {
        running.set(text, resolve);
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
    () => now,
  );
  try {
    const first = await tasks.send("reader", "one", "first", undefined, true);
    const next = await tasks.send(
      "reader",
      "two",
      "next",
      first.contextId,
      true,
    );
    const other = await tasks.send("writer", "one", "other", undefined, true);
    assert.notEqual(other.id, first.id);
    assert.equal(next.status.state, "TASK_STATE_SUBMITTED");
    assert.deepEqual([...running.keys()], ["first", "other"]);
    await assert.rejects(
      tasks.send("writer", "two", "foreign", first.contextId, true),
      /Unknown context/,
    );
    const blocked = tasks.send(
      "reader",
      "one",
      "ignored retry",
      undefined,
      false,
    );
    running.get("first")!("done");
    assert.equal((await blocked).id, first.id);
    await Promise.resolve();
    assert.deepEqual([...running.keys()], ["first", "other", "next"]);
    assert.equal(
      tasks.cancel("reader", next.id).status.state,
      "TASK_STATE_CANCELED",
    );
    assert.throws(() => tasks.cancel("reader", first.id), { code: -32002 });
    assert.throws(() => tasks.get("writer", first.id), { code: -32001 });
    const list = tasks.list("reader", 1, "", { includeArtifacts: false });
    assert.equal(list.totalSize, 2);
    assert.equal(list.tasks[0]?.id, first.id);
    assert.equal(list.tasks[0]?.artifacts, undefined);
    assert.equal(
      tasks.list("reader", 1, list.nextPageToken, { includeArtifacts: false })
        .tasks[0]?.id,
      next.id,
    );
    assert.throws(
      () =>
        tasks.list("writer", 1, list.nextPageToken, {
          includeArtifacts: false,
        }),
      RpcError,
    );
    now += 15 * 60_000;
    assert.throws(() => tasks.get("reader", first.id), { code: -32001 });
    assert.equal(
      tasks.list("reader", 1, "", { includeArtifacts: false }).totalSize,
      0,
    );
  } finally {
    await tasks.close();
  }
});

async function loopbackPort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}

test(
  "fio run serves real client calls with a dedicated ACP executor and reloads credentials",
  { timeout: 30_000 },
  async () => {
    await withDir("fio-a2a-server-", async (dir) => {
      const file = join(dir, "fio.yaml");
      const data = join(dir, "data");
      const log = join(dir, "agent.jsonl");
      const port = await loopbackPort();
      const base = `http://127.0.0.1:${port}`;
      const endpoint = base + "/a2a";
      const cardUrl = base + "/.well-known/agent-card.json";
      const reader = "reader-test";
      const writer = "writer-test";
      const writerRef = newRef("a2a");
      saveSecrets(data, new Map([[writerRef, writer]]));
      const inbound = {
        ...serve(endpoint),
        bind: `127.0.0.1:${port}`,
        allow: {
          reader: { token_env: "INBOUND_READER_TOKEN" },
          writer: { token_env: writerRef },
        },
      };
      const bots = [
        {
          name: "inbound",
          agent: {
            command: process.execPath,
            args: ["--import", TSX, FAKE_AGENT],
            env: {
              FAKE_AGENT_LOG: log,
              FAKE_REJECT_MCP: "1",
              FAKE_REJECT_ENV: `INBOUND_READER_TOKEN,ALIAS,COPIED,${writerRef}`,
              INBOUND_READER_TOKEN: "${INBOUND_READER_TOKEN}",
              COPIED: "${ALIAS}",
            },
          },
          mcp_servers: [{ name: "configured", command: "unused" }],
        },
      ];
      const save = (settings?: unknown) =>
        writeFileSync(
          file,
          JSON.stringify({
            bots,
            ...(settings ? { a2a: { serve: settings } } : {}),
          }),
        );
      save(inbound);
      const child = spawn(
        process.execPath,
        [
          "--import",
          TSX,
          fileURLToPath(new URL("../src/main.ts", import.meta.url)),
          "run",
        ],
        {
          cwd: dir,
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            INBOUND_READER_TOKEN: reader,
            ALIAS: reader,
          },
        },
      );
      const closed = once(child, "close");
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const rpc = (
        method: string,
        params = {},
        token?: string,
        version = "1.0",
      ) =>
        fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "A2A-Version": version,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "request",
            method,
            params,
          }),
        });
      try {
        const socket = join(data, ".restart", "run.sock");
        for (
          let i = 0;
          i < 200 && !existsSync(socket) && child.exitCode === null;
          i++
        )
          await delay(20);
        assert.ok(existsSync(socket), output);
        const cardResponse = await fetch(cardUrl);
        assert.equal(cardResponse.status, 200);
        const card = await cardResponse.json();
        assert.deepEqual(card.supportedInterfaces, [
          { url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        ]);
        assert.equal(
          card.securitySchemes.bearer.httpAuthSecurityScheme.scheme,
          "Bearer",
        );
        assert.doesNotMatch(
          JSON.stringify(card),
          /inbound|configured|workspace|reader|writer|test/,
        );
        assert.equal((await rpc("ListTasks")).status, 401);
        assert.equal((await rpc("ListTasks", {}, "incorrect")).status, 401);
        assert.equal(
          (await (await rpc("ListTasks", {}, reader, "0.3")).json()).error.code,
          -32009,
        );
        for (const [method, code] of [
          ["SendStreamingMessage", -32004],
          ["SubscribeToTask", -32004],
          ["CreateTaskPushNotificationConfig", -32003],
          ["GetExtendedAgentCard", -32007],
        ] as const)
          assert.equal(
            (await (await rpc(method, {}, reader)).json()).error.code,
            code,
          );
        const client = new A2aClient();
        const peer = {
          name: "test",
          endpoint,
          cardUrl,
          tokenEnv: "unused",
          allowPrivate: true,
        };
        const completed = await client.call({
          peer,
          token: reader,
          message: "PERMISSION",
        });
        assert.equal(completed.text, "permission: selected reject");
        assert.equal(completed.status, "completed");
        const again = await client.call({
          peer,
          token: reader,
          message: "hello",
          contextId: completed.contextId,
        });
        assert.equal(again.contextId, completed.contextId);
        assert.equal(again.text, "reply 1 to: hello");
        const send = {
          message: {
            messageId: "retry",
            role: "ROLE_USER",
            parts: [{ text: "SLOW" }],
          },
          configuration: { returnImmediately: true },
        };
        const accepted = (await (await rpc("SendMessage", send, reader)).json())
          .result.task;
        assert.equal(accepted.status.state, "TASK_STATE_WORKING");
        const retry = (await (await rpc("SendMessage", send, reader)).json())
          .result.task;
        assert.equal(retry.id, accepted.id);
        const id = { id: accepted.id };
        assert.equal(
          (await (await rpc("GetTask", id, writer)).json()).error.code,
          -32001,
        );
        assert.equal(
          (await (await rpc("CancelTask", id, writer)).json()).error.code,
          -32001,
        );
        assert.deepEqual(
          (await (await rpc("ListTasks", { peer: "reader" }, writer)).json())
            .result.tasks,
          [],
        );
        assert.equal(
          (await (await rpc("CancelTask", id, reader)).json()).result.status
            .state,
          "TASK_STATE_CANCELED",
        );
        assert.equal(
          (await (await rpc("GetTask", id, reader)).json()).result.status.state,
          "TASK_STATE_CANCELED",
        );
        const firstPage = (
          await (await rpc("ListTasks", { pageSize: 1 }, reader)).json()
        ).result;
        assert.equal(firstPage.totalSize, 3);
        assert.equal(firstPage.tasks.length, 1);
        assert.ok(firstPage.nextPageToken);

        const events = readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const sessions = events.filter(
          ({ method }) => method === "session/new",
        );
        assert.ok(sessions.length >= 2);
        assert.notEqual(sessions[0].pid, sessions[1].pid);
        assert.ok(
          sessions.every(({ params }) => params.mcpServers.length === 0),
        );
        assert.equal(
          events.some(({ method }) => method === "session/load"),
          false,
        );
        save({
          ...inbound,
          allow: { writer: inbound.allow.writer },
          skill_description: "New public description",
        });
        await requestRestart(file, data);
        assert.equal((await rpc("ListTasks", {}, reader)).status, 401);
        assert.deepEqual(
          (await (await rpc("ListTasks", {}, writer)).json()).result.tasks,
          [],
        );
        assert.equal(
          (await (await fetch(cardUrl)).json()).description,
          "New public description",
        );
        save();
        await requestRestart(file, data);
        await assert.rejects(fetch(cardUrl));
      } finally {
        child.kill("SIGTERM");
        assert.equal((await closed)[0], 0, output);
      }
    });
  },
);
