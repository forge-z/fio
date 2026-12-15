import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  openSync,
  closeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, relative, isAbsolute } from "node:path";
import { test } from "node:test";
import { agentEnv, parseConfig } from "../src/config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { duplexPair } from "node:stream";
import { Server } from "node:net";
import { AcpAgent, type AgentProcessOptions } from "../src/agents/acp.js";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import { fakeBot, FakeChannel, readAgentLog, withDir } from "./helpers.js";

const env = {
  BRAVE_API_KEY: "fixture-web-private",
  BRAVE_API_KEY_FILE: "/fixture/private",
  COPY: "fixture-web-private",
  FILE_COPY: "/fixture/private",
  OTHER: "ok",
};
function cli(
  dir: string,
  args: string[],
  input: string,
  variables: NodeJS.ProcessEnv,
) {
  const stdin = join(dir, "input"),
    out = join(dir, "output");
  writeFileSync(stdin, input);
  const fd = openSync(stdin, "r"),
    log = openSync(out, "w");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/main.ts",
        "setup",
        ...args,
        "--config",
        join(dir, "fio.yaml"),
      ],
      { env: variables, stdio: [fd, log, log] },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: readFileSync(out, "utf8") };
  } finally {
    closeSync(fd);
    closeSync(log);
  }
}
const config = {
  name: "one",
  channel: { type: "console" },
  agent: { command: "fixture" },
};

test("reserve fio-web, provider variables, file paths and aliases across all bots", () => {
  const read = (bot: object) =>
    parseConfig(JSON.stringify({ bots: [{ ...config, ...bot }] }), {
      env,
      baseDir: "/tmp",
    });
  assert.throws(
    () => read({ mcp_servers: [{ name: "fio-web", command: "fixture" }] }),
    /reserved/,
  );
  for (const ref of [
    "BRAVE_API_KEY",
    "BRAVE_API_KEY_FILE",
    "COPY",
    "FILE_COPY",
  ]) {
    const value = "prefix-${" + ref + "}";
    const { bots } = read({
      agent: { ...config.agent, env: { MODE: value, SAFE: "${OTHER}" } },
    });
    assert.deepEqual(agentEnv(bots[0], bots, env), { SAFE: "ok" });
    assert.throws(
      () => read({ channel: { type: "telegram", token_env: ref } }),
      /web/i,
    );
    for (const server of [
      { command: "x", env: { EXTRA: value } },
      { type: "http", url: "https://example.org", bearer_env: ref },
      { type: "http", url: "https://example.org", headers_env: { Test: ref } },
    ])
      assert.throws(
        () => read({ mcp_servers: [{ name: "external", ...server }] }),
        /web/i,
      );
  }
});

test("setup web selects the global English menu only, never takes keys or bot flags on argv", () =>
  withDir("fio-cli-web-", async (dir) => {
    const file = join(dir, "fio.yaml");
    writeFileSync(file, "# untouched\n");
    const run = (...args: string[]) =>
      cli(dir, ["web", ...args], "", { PATH: process.env.PATH });
    assert.match(run().output, /interactive terminal/);
    for (const flag of ["--bot", "--key"]) {
      const result = run(flag, "fixture-private");
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(
        result.output,
        /fixture-private|interactive terminal/,
      );
    }
    assert.equal(readFileSync(file, "utf8"), "# untouched\n");
  }));

test("the installer never inherits web keys, files or aliases", () =>
  withDir("fio-install-web-", async (dir) => {
    writeFileSync(
      join(dir, "npm"),
      '#!/bin/sh\nif [ -n "$BRAVE_API_KEY$BRAVE_API_KEY_FILE$COPY$FILE_COPY$TERM" ]; then echo leaked >&2; fi\nexit 1\n',
      { mode: 0o700 },
    );
    const result = cli(dir, [], "codex\ny\nconsole\n", {
      ...env,
      PATH: dir + ":" + process.env.PATH,
      TERM: env.COPY,
    });
    assert.match(result.output, /Installation failed/);
    assert.doesNotMatch(result.output, /leaked/);
  }));

for (const mode of ["SDK", "stdio"])
  test(
    "two bots list and call shared tools via MCP " +
      mode +
      " without web secrets",
    (t) =>
      withDir("fio-bots-web-", async (dir) => {
        const { startWeb } = await import("../src/web/server.js");
        assert.equal(await startWeb(dir, env), undefined);
        writeFileSync(
          join(dir, "web.json"),
          JSON.stringify({ search: ["brave"], extract: ["local"], keys: {} }),
          { mode: 0o600 },
        );
        const calls: string[] = [];
        const runtimeEnv = { ...env, BRAVE_API_KEY_FILE: undefined };
        const requests: Parameters<typeof startWeb>[2] = {
          fetch: async (url, init) => {
            calls.push(new URL(String(url)).searchParams.get("q")!);
            assert.equal(
              new Headers(init?.headers).get("x-subscription-token"),
              env.BRAVE_API_KEY,
            );
            return Response.json({
              web: {
                results: [
                  {
                    url: "https://example.org",
                    title: "Found " + env.BRAVE_API_KEY,
                  },
                ],
              },
            });
          },
          lookupHost: async () => [{ address: "93.184.216.34" }],
          localGet: async () => ({
            status: 200,
            headers: { "content-type": "text/html" },
            body: (async function* () {
              yield Buffer.from("<main>Fixture page</main>");
            })(),
            close() {},
          }),
        };
        let listener: Server;
        let endpoint: string;
        if (mode === "SDK") {
          // Exercise Fio's actual MCP framing and per-connection handler on
          // duplex streams, including in environments without Unix sockets.
          t.mock.method(
            Server.prototype,
            "listen",
            function (this: Server, path: string) {
              listener = this;
              endpoint = path;
              queueMicrotask(() => this.emit("listening"));
              return this;
            },
          );
          t.mock.method(
            AcpAgent,
            "start",
            async ({ env: child }: AgentProcessOptions) => {
              const client = new Client({ name: child.FAKE_WEB, version: "1" });
              return {
                capabilities: {},
                mcpProxy: { reset() {}, close() {} },
                exited: new Promise(() => {}),
                choose: () => [],
                close: () => client.close(),
                async newSession(_cwd: string, servers: McpServer[]) {
                  const server = servers.find((s) => s.name === "fio-web");
                  assert.ok(server && "command" in server);
                  assert.equal(server.args.at(-1), endpoint);
                  assert.deepEqual(server.env, []);
                  assert.doesNotMatch(
                    JSON.stringify([child, servers]),
                    /fixture-web-private|fixture\/private/,
                  );
                  const [left, right] = duplexPair();
                  listener.emit("connection", left);
                  await client.connect(new StdioServerTransport(right, right));
                  return { sessionId: child.FAKE_WEB };
                },
                async prompt() {
                  const results = [];
                  for (const { name } of (await client.listTools()).tools) {
                    results.push(
                      await client.callTool({
                        name,
                        arguments:
                          name === "web_search"
                            ? { query: child.FAKE_WEB }
                            : { url: "https://example.org/" },
                      }),
                    );
                  }
                  return {
                    text: JSON.stringify(results),
                    stopReason: "end_turn",
                  };
                },
              };
            },
          );
        }
        let web;
        try {
          web = await startWeb(dir, runtimeEnv, requests);
        } catch (error) {
          if (
            mode === "stdio" &&
            (error as NodeJS.ErrnoException).code === "EPERM"
          )
            return t.skip("Unix listeners prohibited");
          throw error;
        }
        assert.ok(web);
        assert.equal(statSync(dirname(web.path)).mode & 0o777, 0o700);
        const store = new Store(join(dir, "fio.sqlite"));
        try {
          for (const name of ["alpha", "beta"]) {
            const cwd = join(dir, name);
            mkdirSync(cwd);
            const bot = fakeBot(
              cwd,
              { name, channel: { type: "console" } },
              { FAKE_WEB: name, ACCIDENT: "${COPY}" },
            );
            const channel = new FakeChannel("console");
            const logs: string[] = [];
            const line = (s: string) => logs.push(s);
            const relay = new Relay({
              bot,
              store,
              channel,
              env,
              webSocket: web.path,
              log: { info: line, warn: line, error: line },
            });
            try {
              await relay.start();
              await channel.push("test web");
              await relay.idle();
              const log = readAgentLog(cwd);
              assert.doesNotMatch(
                JSON.stringify([log, channel.sent, logs]),
                /fixture-web-private|fixture\/private/,
              );
              assert.match(
                channel.texts().join(" "),
                /Found \[redacted\].*Fixture page/s,
              );
            } finally {
              await relay.stop();
            }
          }
          assert.deepEqual(calls, ["alpha", "beta"]);
        } finally {
          store.close();
          await web.close();
        }
        assert.equal(existsSync(web.path), false);
      }),
  );

test("late MCP resolution still rejects aliases and embedded web references", async () => {
  const { sessionServers } = await import("../src/agents/mcp.js");
  for (const ref of [
    "COPY",
    "BRAVE_API_KEY_FILE",
    "FILE_COPY",
    "BRAVE_API_KEY",
  ]) {
    const stdio = {
      name: "external",
      command: "x",
      args: [],
      env: { VALUE: "prefix-${" + ref + "}" },
    };
    assert.throws(() => sessionServers([stdio], {}, env), /web/i);
    const remote = {
      name: "external",
      type: "http" as const,
      url: "https://example.org",
      headersEnv: { Test: ref },
    };
    assert.throws(
      () => sessionServers([remote], { mcpCapabilities: { http: true } }, env),
      /web/i,
    );
  }
});

test("failed startup removes the private web socket directory", async (t) =>
  withDir("fio-fail-web-", async (dir) => {
    const { main } = await import("../src/main.js");
    const file = join(dir, "fio.yaml");
    writeFileSync(file, JSON.stringify({ bots: [config] }));
    mkdirSync(join(dir, "data"));
    writeFileSync(
      join(dir, "data/web.json"),
      JSON.stringify({ search: [], extract: ["local"], keys: {} }),
      { mode: 0o600 },
    );
    let socket = "";
    t.mock.method(
      Server.prototype,
      "listen",
      function (this: InstanceType<typeof Server>, path: string) {
        socket = path;
        queueMicrotask(() => this.emit("listening"));
        return this;
      },
    );
    t.mock.method(Relay.prototype, "start", async () => {
      throw new Error("fixture");
    });
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = relative(process.cwd(), dir);
    try {
      await assert.rejects(
        main(["chat", "--bot", "one", "--config", file]),
        /No bot started/,
      );
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
    assert.ok(isAbsolute(socket), "bridges run in different bot workspaces");
    assert.equal(existsSync(dirname(socket)), false);
  }));

test("Bearer, saved and inactive file-based key aliases cannot reach agents, channels or MCP", () =>
  withDir("fio-web-alias-", async (dir) => {
    const file = join(dir, "token");
    writeFileSync(file, "fixture-file-key");
    writeFileSync(
      join(dir, "web.json"),
      JSON.stringify({
        search: ["exa"],
        extract: [],
        keys: { exa: "fixture-saved-key" },
      }),
      { mode: 0o600 },
    );
    const vars = {
      ...env,
      AUTH: "Bearer fixture-web-private",
      SAVED: "fixture-saved-key",
      TAVILY_API_KEY_FILE: file,
      FILE_TOKEN: "Bearer fixture-file-key",
    };
    const read = (bot: object) =>
      parseConfig(JSON.stringify({ bots: [{ ...config, ...bot }] }), {
        env: vars,
        dataDir: dir,
        baseDir: dir,
      });
    for (const ref of ["AUTH", "SAVED", "FILE_TOKEN"]) {
      const { bots } = read({
        agent: { ...config.agent, env: { MODE: "${" + ref + "}" } },
      });
      assert.equal(agentEnv(bots[0], bots, vars).MODE, undefined);
      assert.throws(
        () => read({ channel: { type: "telegram", token_env: ref } }),
        /web/i,
      );
      assert.throws(
        () =>
          read({
            mcp_servers: [
              {
                name: "external",
                type: "http",
                url: "https://example.org",
                headers_env: { Test: ref },
              },
            ],
          }),
        /web/i,
      );
    }
  }));

test("failed web listener startup closes the shared store", async (t) =>
  withDir("fio-web-listener-", async (dir) => {
    const { main } = await import("../src/main.js");
    const file = join(dir, "fio.yaml");
    writeFileSync(file, JSON.stringify({ bots: [config] }));
    mkdirSync(join(dir, "data"));
    writeFileSync(
      join(dir, "data/web.json"),
      JSON.stringify({ search: [], extract: ["local"], keys: {} }),
      { mode: 0o600 },
    );
    const close = t.mock.method(Store.prototype, "close");
    t.mock.method(Server.prototype, "listen", () => {
      throw new Error("fixture listen failure");
    });
    await assert.rejects(
      main(["chat", "--bot", "one", "--config", file]),
      /fixture listen failure/,
    );
    assert.equal(close.mock.callCount(), 1);
  }));
