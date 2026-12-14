import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { stringify } from "yaml";
import { AcpAgent, type AgentProcessOptions } from "../src/agents/acp.js";
import { runtimeServers } from "../src/agents/mcp.js";
import { administer } from "../src/bots.js";
import { loadConfig } from "../src/config.js";
import { harness } from "../src/harnesses.js";
import { manage } from "../src/manage.js";
import { withDir } from "./helpers.js";

function fixture(t: TestContext, dir: string) {
  const file = join(dir, "fio.yaml");
  const original = process.env;
  process.env = { FIO_DATA_DIR: dir, TMPDIR: dir, PATH: "/usr/bin:/bin" };
  t.after(() => {
    process.env = original;
  });
  const pi = harness(dir, "pi");
  mkdirSync(pi.binDir, { recursive: true });
  for (const path of [pi.agent.command, join(pi.binDir, "pi")])
    writeFileSync(path, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const id = "11111111-2222-3333-4444-555555555555";
  mkdirSync(join(dir, "profiles", id), { recursive: true });
  writeFileSync(
    join(dir, "profiles/index.json"),
    JSON.stringify([{ name: "coder", preset: "pi", id }]),
  );
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  async function run(...answers: string[]) {
    lines.length = 0;
    async function ask() {
      assert.ok(answers.length, "Unexpected prompt");
      return answers.shift()!;
    }
    await administer(file, ask, ask);
    assert.deepEqual(answers, []);
    const output = lines.join("\n");
    assert.doesNotMatch(
      output,
      /synthetic|private\.example|PRIVATE_HEADER|11111111/,
    );
    return output;
  }
  return { file, pi, id, run, lines };
}

for (const pick of ["1", "pi legacy"])
  test(
    "Pi discovery before gateway uses the selected account " + pick,
    async (t) =>
      withDir("fio-pi-", async (dir) => {
        const { run, file, id } = fixture(t, dir);
        const requests: unknown[] = [];
        const start = t.mock.method(
          AcpAgent,
          "start",
          async (_options: AgentProcessOptions) => ({
            async newSession(_cwd: string, servers: unknown[]) {
              requests.push(servers);
              throw new RequestError(-32000, "synthetic message", {
                token: "synthetic data",
              });
            },
            async close() {},
          }),
        );
        // Harness probes right away; Enter on Harness probes a fresh ACP again.
        const output = await run(
          "2",
          "1",
          "1",
          "coder",
          "2",
          pick,
          "2",
          "",
          "b",
          "b",
          "s",
        );
        assert.deepEqual(requests, [[], []]);
        assert.equal(
          start.mock.calls[0].arguments[0].env.FIO_PROFILE,
          pick === "1" ? id : undefined,
        );
        assert.equal(output.match(/Authentication required/gi)?.length, 2);
        assert.match(
          output,
          /1 - Pi · coder\nc - Custom installed ACP executable/,
        );
        if (pick === "1") {
          assert.match(output, /Harness +Pi · coder/);
          assert.match(output, /fio login coder.*\/login/);
        } else {
          assert.match(output, /Harness +Pi \(legacy default\)/);
          assert.match(output, /not a named profile/i);
          assert.match(output, /Harness.*default/i);
          assert.doesNotMatch(output, /fio login coder/);
        }
        assert.doesNotMatch(output, /Cannot inspect ACP|HTTP MCP/);
        assert.ok(!existsSync(file));
      }),
  );

test("A lookalike authentication error stays generic in the wizard", async (t) =>
  withDir("fio-pi-error-", async (dir) => {
    const { run } = fixture(t, dir);
    t.mock.method(AcpAgent, "start", async () => ({
      async newSession() {
        throw { code: -32000, message: "Authentication required synthetic" };
      },
      async close() {},
    }));
    const output = await run("2", "1", "1", "coder", "2", "1", "b", "b", "s");
    assert.match(
      output,
      /Cannot inspect ACP options. Check the harness, login, workspace and bot settings/,
    );
    assert.doesNotMatch(output, /Authentication required|fio login/);
  }));

test("Pi setup warns before saving managed HTTP MCP from the submenu and keeps the runtime error", async (t) =>
  withDir("fio-pi-http-", async (dir) => {
    const { file, id, run, lines } = fixture(t, dir);
    await assert.rejects(
      run(
        "2",
        "1",
        "1",
        "bot",
        "2",
        "1",
        "3",
        "1",
        "123:synthetic",
        "42",
        "4",
        "1",
        "synthetic-key",
        "s",
        "s",
        "s",
        "s",
      ),
      /Restart could not be confirmed/,
    );
    const output = lines.join("\n");
    assert.match(output, /Pi.*HTTP MCP.*mcpCapabilities\.http/);
    assert.doesNotMatch(output, /synthetic|11111111/);
    const bot = loadConfig(file).bots[0];
    assert.equal(bot.agent.env.FIO_PROFILE, id);
    assert.equal(bot.mcpServers[0].type, "http");
    await assert.rejects(
      runtimeServers(
        bot.mcpServers,
        { mcpCapabilities: { http: false, sse: false } },
        {},
        dir,
      ),
      /HTTP MCP requires an agent advertising mcpCapabilities\.http/,
    );
    const saved = readFileSync(file, "utf8");
    const edit = await run("2", "2", "1", "b", "b", "s");
    assert.match(edit, /Pi.*HTTP MCP.*mcpCapabilities\.http/);
    assert.equal(readFileSync(file, "utf8"), saved);
  }));

test("Pi setup warns for custom HTTP MCP on a default account, never for stdio alone or another harness", async (t) =>
  withDir("fio-pi-custom-", async (dir) => {
    const { file, pi, run, lines } = fixture(t, dir);
    const bot = {
      name: "coder",
      agent: pi.agent,
      channel: { type: "console" },
      mcp_servers: [{ name: "local", command: "fixture" }],
    };
    writeFileSync(file, stringify({ bots: [bot] }));
    const edit = ["2", "2", "1"];
    assert.doesNotMatch(await run(...edit, "b", "b", "s"), /HTTP MCP/);
    await manage(file, "mcp", [
      "--bot",
      "coder",
      "--add",
      "remote",
      "--url",
      "https://private.example/mcp",
      "--bearer-env",
      "PRIVATE_HEADER",
    ]);
    assert.match(lines.join("\n"), /Pi.*HTTP MCP.*mcpCapabilities\.http/);
    assert.doesNotMatch(lines.join("\n"), /private\.example|PRIVATE_HEADER/);
    const saved = readFileSync(file, "utf8");
    const output = await run(
      ...edit,
      "2",
      "c",
      "another-acp",
      "[]",
      "b",
      "b",
      "s",
    );
    assert.match(
      output,
      /Harness +Pi \(legacy default\)[\s\S]*Pi.*HTTP MCP.*mcpCapabilities\.http/,
    );
    assert.doesNotMatch(
      output.split("custom ACP agent (not managed)").at(-1)!,
      /HTTP MCP/,
    );
    assert.equal(readFileSync(file, "utf8"), saved);
  }));
