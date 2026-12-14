import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { AcpAgent } from "../src/agents/acp.js";
import { stringify } from "yaml";
import { botDefaults, loadConfig } from "../src/config.js";
import { harness as installedHarness } from "../src/harnesses.js";
import { inspectAgent } from "../src/manage.js";
import { listProfiles } from "../src/profiles.js";
import { fakeBot, harness, readAgentLog, withDir } from "./helpers.js";

function fixture(dir: string, env: Record<string, string> = {}) {
  const agent = fakeBot(dir, {}, env).agent;
  const file = join(dir, "fio.yaml");
  const original =
    "# keep this comment\n" +
    stringify({
      bots: [
        {
          name: "other",
          channel: { type: "telegram" },
          agent: { command: "untouched" },
        },
        {
          name: "test",
          channel: { type: "console" },
          agent: {
            command: agent.command,
            args: agent.args,
            cwd: dir,
            env: agent.env,
          },
        },
      ],
    });
  writeFileSync(file, original);
  function run(area: string, ...args: string[]) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/main.ts",
        "setup",
        area,
        "--config",
        file,
        "--bot",
        "test",
        ...args,
      ],
      {
        env: { PATH: process.env.PATH, TEST_REF: "fake-sensitive-value" },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /fake-sensitive-value/);
    return result;
  }
  return {
    file,
    original,
    run,
    read: () => readFileSync(file, "utf8"),
    bot: () => loadConfig(file).bots[1]!,
  };
}

test("setup mcp adds installed stdio and HTTP servers without running them, backs up privately and lists names only", async () => {
  await withDir("fio-manage-", async (dir) => {
    const f = fixture(dir);
    const before = statSync(f.file).ino;
    const add = f.run(
      "mcp",
      "--add",
      "local",
      "--command",
      "/opt/bin/local-mcp",
      "--env",
      "ACCESS_TOKEN=TEST_REF",
    );
    assert.equal(add.status, 0, add.stderr);
    assert.notEqual(statSync(f.file).ino, before);
    const backup = readdirSync(dir).find((name) =>
      name.startsWith("fio.yaml.bak-"),
    )!;
    assert.equal(readFileSync(join(dir, backup), "utf8"), f.original);
    for (const file of [f.file, join(dir, backup)])
      assert.equal(statSync(file).mode & 0o777, 0o600);
    const http = f.run(
      "mcp",
      "--add",
      "remote",
      "--url",
      "https://tools.example/mcp",
      "--bearer-env",
      "TEST_REF",
      "--header-env",
      "X-Team=TEAM",
    );
    assert.equal(http.status, 0, http.stderr);
    assert.match(f.read(), /# keep this comment/);
    assert.match(f.read(), /\$\{TEST_REF\}/);
    assert.doesNotMatch(f.read(), /fake-sensitive-value/);
    assert.equal(loadConfig(f.file).bots[0]!.agent.command, "untouched");
    assert.equal(f.bot().mcpServers.length, 2);
    const list = f.run("mcp");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /local.*stdio/);
    assert.match(list.stdout, /remote.*http/);
    assert.doesNotMatch(list.stdout, /tools.example|TEST_REF|opt\/bin/);
    assert.equal(readAgentLog(dir).length, 0);
    const saved = f.read();
    assert.notEqual(
      f.run("mcp", "--add", "remote", "--command", "server").status,
      0,
    );
    assert.equal(f.read(), saved);
  });
});

test("setup mcp rejects literal secrets, unsafe URLs, conflicting headers, channel refs, runners and reserved names without writing", async () => {
  await withDir("fio-reject-", async (dir) => {
    const f = fixture(dir);
    const http = ["--add", "remote", "--url", "https://tools.example/mcp"];
    for (const args of [
      [...http, "--bearer-env", "fake-sensitive-value"],
      [...http, "--header-env", "Authorization=fake-sensitive-value"],
      [...http, "--bearer-env", "TELEGRAM_BOT_TOKEN"],
      [...http, "--bearer-env", "A", "--header-env", "authorization=B"],
      [...http, "--header-env", "Host=OTHER"],
      ["--add", "local", "--command", "npx"],
      ["--add", "fio-memory", "--command", "server"],
      [
        "--add",
        "local",
        "--command",
        "server",
        "--env",
        "TOKEN=fake-sensitive-value",
      ],
      ...[
        "http://example.org",
        "https://example.org/mcp?token=fake-sensitive-value",
        "https://fake-sensitive-value@example.org/mcp",
      ].map((url) => ["--add", "remote", "--url", url]),
    ]) {
      const bad = f.run("mcp", ...args);
      assert.equal(bad.status, 1, bad.stdout);
      assert.match(bad.stderr, /MCP|mcp_servers|environment|reserved/i);
    }
    assert.equal(f.read(), f.original);
    assert.deepEqual(readdirSync(dir), ["fio.yaml"]);
  });
});

test("native HTTP uses advertised ACP capability and resolves headers for new and loaded sessions only", async () => {
  await withDir("fio-http-", async (dir) => {
    const f = fixture(dir, { FAKE_HTTP: "1" });
    const add = f.run(
      "mcp",
      "--add",
      "remote",
      "--url",
      "https://tools.example/mcp",
      "--bearer-env",
      "FIO_TEST_BEARER",
      "--header-env",
      "X-Team=FIO_TEST_TEAM",
    );
    assert.equal(add.status, 0, add.stderr);
    const h = await harness(dir, f.bot(), {
      env: { FIO_TEST_BEARER: "synthetic", FIO_TEST_TEAM: "team" },
    });
    try {
      for (const word of ["one", "two"]) {
        await h.channel.push(word);
        await h.relay.idle();
        await h.relay.closeAgents();
      }
      const calls = readAgentLog(dir).filter((l) =>
        ["session/new", "session/load"].includes(l.method),
      );
      assert.equal(calls.length, 2);
      for (const req of calls)
        assert.deepEqual((req.params.mcpServers as unknown[])[1], {
          name: "remote",
          type: "http",
          url: "https://tools.example/mcp",
          headers: [
            { name: "Authorization", value: "Bearer synthetic" },
            { name: "X-Team", value: "team" },
          ],
        });
    } finally {
      await h.close();
    }
  });
});

test("unsupported HTTP and unsafe headers block sessions; missing bearer omits the server", async () => {
  for (const [cap, value, reason] of [
    ["0", "synthetic", /mcpCapabilities.http/],
    ["1", "", /unavailable/i],
    ["1", "bad\nvalue", /header/i],
  ] as const) {
    await withDir("fio-http-fail-", async (dir) => {
      const f = fixture(dir, { FAKE_HTTP: cap });
      assert.equal(
        f.run(
          "mcp",
          "--add",
          "remote",
          "--url",
          "https://tools.example/mcp",
          "--bearer-env",
          "FIO_TEST_BEARER",
        ).status,
        0,
      );
      const h = await harness(dir, f.bot(), {
        env: { FIO_TEST_BEARER: value },
      });
      try {
        await h.channel.push("hi");
        await h.relay.idle();
        assert.match(h.channel.texts()[0]!, reason);
        const opened = readAgentLog(dir).find(
          (l) => l.method === "session/new",
        );
        assert.equal(!!opened, value === "");
        if (opened)
          assert.doesNotMatch(
            JSON.stringify(opened.params.mcpServers),
            /remote|tools.example/,
          );
      } finally {
        await h.close();
      }
    });
  }
});

test("setup agent discovers grouped model values, refreshes effort after model and only saves confirmed choices", async () => {
  await withDir("fio-options-", async (dir) => {
    const f = fixture(dir, { FAKE_OPTIONS: "yes", FAKE_PROBE_PERMISSION: "1" });
    const list = f.run("agent");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /model.*tiny.*deep/);
    assert.match(list.stdout, /effort.*low/);
    assert.doesNotMatch(list.stdout, /autopilot|unsafe|high/);
    assert.equal(f.read(), f.original);
    const bad = f.run("agent", "--effort", "high");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /effort.*advertis/i);
    assert.equal(f.read(), f.original);
    const saved = f.run("agent", "--model", "deep", "--effort", "high");
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(f.bot().agent.model, "deep");
    assert.equal(f.bot().agent.effort, "high");
    const log = readAgentLog(dir);
    assert.equal(
      log.find((l) => l.method === "probe/permission")?.params.outcome,
      "cancelled",
    );
    assert.ok(
      log
        .filter((l) => l.method === "session/new")
        .every((l) => JSON.stringify(l.params.mcpServers) === "[]"),
    );
    assert.deepEqual(
      log
        .filter((l) => l.method === "session/set_config_option")
        .map((l) => [l.params.configId, l.params.value]),
      [
        ["engine", "deep"],
        ["reasoning", "high"],
      ],
    );
    assert.ok(
      !log.some((l) => ["session/prompt", "session/load"].includes(l.method)),
    );
  });
});

test("setup agent refuses missing, mode-only, unconfirmed or rejected options without modifying YAML", async () => {
  for (const mode of ["none", "mode", "ignore", "reject"])
    await withDir("fio-options-bad-", async (dir) => {
      const f = fixture(dir, { FAKE_OPTIONS: mode });
      const result = f.run("agent", "--model", "deep");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /model.*(advertis|confirm|reject)/i);
      assert.equal(f.read(), f.original);
      assert.equal(
        readAgentLog(dir).some((l) => l.params.configId === "model"),
        false,
      );
    });
});

test("model then effort are applied on new and loaded sessions, with no extra session or prompt", async () => {
  await withDir("fio-apply-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_OPTIONS: "yes" });
    bot.agent.model = "deep";
    bot.agent.effort = "high";
    const h = await harness(dir, bot);
    try {
      await h.channel.push("first");
      await h.relay.idle();
      await h.channel.push("second");
      await h.relay.idle();
      await h.relay.closeAgents();
      await h.channel.push("third");
      await h.relay.idle();
      const seq = readAgentLog(dir)
        .filter((l) => l.method.startsWith("session/"))
        .map((l) => l.params.value ?? l.method);
      assert.deepEqual(seq, [
        "session/new",
        "deep",
        "high",
        "session/prompt",
        "session/prompt",
        "session/load",
        "deep",
        "high",
        "session/prompt",
      ]);
    } finally {
      await h.close();
    }
  });
});

test("unsupported settings on resume keep the stored session and stop the turn", async () => {
  await withDir("fio-keep-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_OPTIONS: "yes" });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("first");
      await h.relay.idle();
      const id = h.store.activeSession("test", "42")!.session_id;
      await h.relay.closeAgents();
      bot.agent.model = "gone";
      await h.channel.push("second");
      await h.relay.idle();
      await h.channel.push("retry after failed setup");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /model.*advertis/i);
      assert.equal(h.store.activeSession("test", "42")?.session_id, id);
      const log = readAgentLog(dir);
      assert.equal(log.filter((l) => l.method === "session/new").length, 1);
      assert.equal(log.filter((l) => l.method === "session/prompt").length, 1);
    } finally {
      await h.close();
    }
  });
});

test("MCP credentials echoed in agent errors stay out of chat, logs and turn records", async () => {
  await withDir("fio-errors-", async (dir) => {
    const bot = fakeBot(
      dir,
      {
        mcpServers: [
          {
            name: "remote",
            type: "http",
            url: "https://tools.example/mcp",
            bearerEnv: "REF",
            headersEnv: {},
          },
        ],
      },
      { FAKE_HTTP: "1", FAKE_ERROR: "1" },
    );
    const h = await harness(dir, bot, { env: { REF: "synthetic-secret" } });
    try {
      await h.channel.push("hi");
      await h.relay.idle();
      assert.match(h.channel.texts()[0]!, /could not run/i);
      assert.doesNotMatch(
        JSON.stringify([
          h.logs,
          h.channel.texts(),
          h.store.get("SELECT error FROM turns"),
        ]),
        /synthetic-secret/,
      );
    } finally {
      await h.close();
    }
  });
});

test("setup mcp --list works with a flow sequence and a read-only operation creates no backup", async () => {
  await withDir("fio-list-", async (dir) => {
    const f = fixture(dir);
    writeFileSync(
      f.file,
      f.original.replace(
        "  - name: test",
        "  - name: test\n    mcp_servers: []",
      ),
    );
    const list = f.run("mcp", "--list");
    assert.equal(list.status, 0, list.stderr);
    assert.deepEqual(readdirSync(dir), ["fio.yaml"]);
    const add = f.run("mcp", "--add", "notes", "--command", "notes-mcp");
    assert.equal(add.status, 0, add.stderr);
    assert.equal(f.bot().mcpServers[0]!.name, "notes");
  });
});

test("Telegram slash commands list live options and select model then effort without sending a prompt", async () => {
  await withDir("fio-slash-", async (dir) => {
    const h = await harness(dir, fakeBot(dir, {}, { FAKE_OPTIONS: "yes" }));
    try {
      for (const text of [
        "/model",
        "/model deep",
        "/thinking",
        "/thinking high",
      ]) {
        await h.channel.push(text);
        await h.relay.idle();
      }
      const replies = h.channel.texts();
      assert.match(replies[0]!, /tiny[\s\S]*deep/);
      assert.match(replies[1]!, /Model set to deep/);
      assert.match(replies[2]!, /low[\s\S]*high/);
      assert.match(replies[3]!, /Effort set to high/);
      assert.deepEqual(
        readAgentLog(dir)
          .filter((l) => l.method.startsWith("session/"))
          .map((l) => l.params.value ?? l.method),
        ["session/new", "deep", "high"],
      );
    } finally {
      await h.close();
    }
  });
});

test("ACP authentication guidance distinguishes named Pi and default accounts without disclosing diagnostics", async (t) => {
  const message = "Authentication required -32000 synthetic-secret";
  let error: unknown = new RequestError(-32000, message, {
    token: "synthetic-secret",
  });
  let initialize = false;
  t.mock.method(AcpAgent, "start", async () => {
    if (initialize) throw new Error("synthetic-secret", { cause: error });
    return {
      async newSession() {
        throw error;
      },
      async close() {},
    };
  });
  await withDir("fio-auth-", async (dir) => {
    const pi = installedHarness(dir, "pi");
    mkdirSync(pi.binDir, { recursive: true });
    writeFileSync(pi.agent.command, "", { mode: 0o700 });
    writeFileSync(join(pi.binDir, "pi"), "", { mode: 0o700 });
    const id = "b29c204b-6e59-4407-bf50-8406164bcc0b";
    mkdirSync(join(dir, "profiles", id), { recursive: true });
    writeFileSync(
      join(dir, "profiles/index.json"),
      JSON.stringify([{ name: "coder", preset: "pi", id }]),
    );
    const bot = botDefaults("test", dir);
    mkdirSync(bot.agent.cwd, { recursive: true });
    const [named, fallback] = listProfiles(dir, [bot]);
    Object.assign(bot.agent, named.agent);
    await assert.rejects(
      inspectAgent(bot, [bot], {}, undefined, dir),
      (error: Error) => {
        assert.match(error.message, /fio login coder.*\/login/);
        assert.doesNotMatch(error.message, /synthetic-secret/);
        return true;
      },
    );
    Object.assign(bot.agent, fallback.agent);
    await assert.rejects(
      inspectAgent(bot, [bot], {}, async () => undefined, dir),
      (error: Error) => {
        assert.match(
          error.message,
          /Pi.*default account.*named profile.*Harness.*\/login/i,
        );
        assert.doesNotMatch(error.message, /fio login coder|synthetic-secret/);
        return true;
      },
    );
    bot.agent.command = join(dir, "unmanaged");
    initialize = true;
    await assert.rejects(inspectAgent(bot, [bot], {}, undefined, dir), {
      message:
        "Authentication required. Sign in to the configured agent account and retry.",
    });
    initialize = false;
    for (error of [
      new RequestError(-32602, message),
      { code: -32000, message },
    ]) {
      await assert.rejects(inspectAgent(bot, [bot], {}, undefined, dir), {
        message:
          "Cannot inspect ACP options. Check the installed agent, working directory and login.",
      });
    }
  });
});
