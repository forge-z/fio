import { listenRestart } from "../src/restart.js";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { withDir, fakeBot, readAgentLog, FAKE_AGENT, TSX } from "./helpers.js";
import { administer } from "../src/bots.js";
import { loadConfig, agentEnv } from "../src/config.js";
import { readSecret } from "../src/secrets.js";

async function isolated(prefix: string, fn: (dir: string) => Promise<void>) {
  const old = process.env;
  process.env = { PATH: "/usr/bin:/bin" };
  try {
    await withDir(prefix, fn);
  } finally {
    process.env = old;
  }
}

function session(file: string, ...answers: string[]) {
  const hidden: string[] = [];
  async function ask(prompt: string, fallback = "") {
    assert.ok(answers.length, "Missing input for " + prompt);
    return answers.shift()! || fallback;
  }
  return administer(file, ask, async (prompt, secret) => {
    const value = await ask(prompt);
    if (secret) hidden.push(value);
    return value;
  }).then(() => {
    assert.deepEqual(answers, []);
    return hidden;
  });
}
function fixture(dir: string) {
  const file = join(dir, "fio.yaml");
  const bin = join(dir, "data/harnesses/claude/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "claude-agent-acp"])
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  return file;
}
// Root s applies and restarts; listen like a running Fio would.
async function listening(t: TestContext, file: string) {
  const server = await listenRestart(
    file,
    join(dirname(file), "data"),
    async () => {},
  );
  t.after(() => server.close());
}
// Harnesses: New Claude "work" and Add account "personal", both saved now.
const profiles = ["1", "1", "2", "work", "2", "1", "personal", "s"];
// Bots > New bot: Name, Gateway (hidden token, IDs), then Harness.
const telegram = [
  "2",
  "1",
  "1",
  "one",
  "3",
  "1",
  "123:synthetic",
  "42",
  "2",
  "1",
];
const telegramLegacy = [...telegram.slice(0, -1), "claude legacy"];
// Editor s, Bots s, root s.
const apply = ["s", "s", "s"];
test("switching from Telegram to WhatsApp drops the Telegram menu setting", async (t) =>
  isolated("fio-wa-menu-", async (dir) => {
    const output: string[] = [];
    t.mock.method(console, "log", (line: string) => output.push(line));
    const file = fixture(dir);
    await listening(t, file);
    await session(file, ...profiles, ...telegram, "t", "complete", ...apply);
    assert.equal(
      parse(readFileSync(file, "utf8")).bots[0].channel.menu,
      "complete",
    );

    output.length = 0;
    await session(file, "2", "2", "1", "2", "2", "synthetic-wa", "t", ...apply);
    const channel = parse(readFileSync(file, "utf8")).bots[0].channel;
    assert.equal(channel.type, "whatsapp_agent");
    assert.equal(channel.menu, undefined);
    const editorViews = output.filter((line) => line.includes("Bot · one"));
    assert.match(editorViews[0]!, /Telegram menu complete/);
    assert.doesNotMatch(editorViews.at(-1)!, /Telegram menu/);
  }));

test("first run, independent Claude profiles, hidden gateways, discard, root save, edit and retire", async (t) =>
  isolated("fio-flow-", async (dir) => {
    const output: string[] = [];
    t.mock.method(console, "log", (v: string) => output.push(v));
    const file = fixture(dir);
    await listening(t, file);
    await session(file, ...profiles, ...telegram, "b", "b", "s");
    assert.ok(!existsSync(file));
    assert.ok(!existsSync(join(dir, "data/credentials")));
    const typed = await session(
      file,
      ...telegram,
      "s",
      "1",
      "1",
      "two",
      "2",
      "2",
      "3",
      "2",
      "synthetic-wa",
      ...apply,
    );
    assert.deepEqual(typed, ["123:synthetic", "synthetic-wa"]);
    const config = loadConfig(file);
    const [one, two] = config.bots;
    assert.ok(one.channel && two.channel);
    assert.equal(one.channel.type, "telegram");
    assert.equal(one.channel.menu, "essential");
    assert.equal(one.agent.command, two.agent.command);
    const envs = config.bots.map((bot) =>
      agentEnv(bot, config.bots, {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "synthetic",
      }),
    );
    assert.notEqual(envs[0].HOME, envs[1].HOME);
    assert.equal(envs[0].ANTHROPIC_API_KEY, undefined);
    assert.equal(
      readSecret(config.dataDir, one.channel.tokenEnv!),
      "123:synthetic",
    );
    assert.equal(
      readSecret(config.dataDir, two.channel.tokenEnv!),
      "synthetic-wa",
    );
    assert.equal(two.channel.type, "whatsapp_agent");
    const before = readFileSync(file, "utf8");
    await session(file, "2", "2", "1", "2", "1", "", "", ...apply);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.match(
      output.join("\n"),
      /Nothing to save\. Fio was not restarted\./,
    );
    await session(
      file,
      "2",
      "2",
      "1",
      "t",
      "complete",
      "2",
      "1",
      "123:rotation",
      "73",
      "s",
      "3",
      "2",
      "two",
      "s",
      "s",
    );
    assert.equal(loadConfig(file).bots.length, 1);
    assert.deepEqual(
      parse(readFileSync(file, "utf8")).bots[0].channel.allowed_user_ids,
      [73],
    );
    assert.equal(
      parse(readFileSync(file, "utf8")).bots[0].channel.menu,
      "complete",
    );
    assert.equal(
      readSecret(config.dataDir, one.channel.tokenEnv!),
      "123:synthetic",
    );
    assert.equal(parse(readFileSync(file, "utf8")).retired_bots[0].name, "two");
    for (const path of readdirSync(dir).filter((p) =>
      p.startsWith("fio.yaml"),
    )) {
      assert.equal(statSync(join(dir, path)).mode & 0o777, 0o600);
      assert.doesNotMatch(
        readFileSync(join(dir, path), "utf8"),
        /synthetic|rotation/,
      );
    }
    assert.match(
      output.join("\n"),
      /1 - Harnesses[\s\S]*2 - Bots[\s\S]*3 - Search & extract/,
    );
    assert.doesNotMatch(output.join("\n"), /synthetic|rotation|^q - /m);
    assert.equal(output.filter((line) => line === "Fio restarted.").length, 2);
  }));
test("same editable form selects model and dependent thinking from fake ACP only after choosing Harness", async (t) =>
  isolated("fio-choices-", async (dir) => {
    t.mock.method(console, "log", () => {});
    const file = fixture(dir),
      cwd = join(dirname(file), "agent");
    mkdirSync(cwd);
    const { command, args, env } = fakeBot(
      cwd,
      {},
      { FAKE_OPTIONS: "yes" },
    ).agent;
    const original =
      "# preserved\n" +
      stringify({
        bots: [
          {
            name: "fixture",
            channel: { type: "console" },
            agent: { command, args, env, cwd },
            mcp_servers: [{ name: "custom", command: "mock" }],
          },
        ],
      });
    writeFileSync(file, original);
    await listening(t, file);
    await session(file, "2", "2", "1", "b", "b", "s");
    assert.deepEqual(readAgentLog(cwd), []);
    await session(file, "2", "2", "1", "1", "", "2", "2", ...apply);
    const [bot] = loadConfig(file).bots;
    assert.equal(bot.agent.model, "deep");
    assert.equal(bot.agent.effort, "high");
    assert.equal(bot.mcpServers[0].name, "custom");
    assert.match(readFileSync(file, "utf8"), /^# preserved/);
    assert.ok(
      !readAgentLog(cwd).some((entry) => entry.method === "session/prompt"),
    );
  }));
test("root s commits a validated bot with MCP before requesting a restart and reports missing relay", async (t) =>
  isolated("fio-quit-", async (dir) => {
    const file = fixture(dir);
    t.mock.method(console, "log", () => {});
    await assert.rejects(
      session(
        file,
        ...telegramLegacy,
        "4",
        "1",
        "fake-composio",
        "2",
        "fake-executor",
        "s",
        ...apply,
      ),
      /Restart could not be confirmed/,
    );
    const config = loadConfig(file);
    assert.equal(config.bots[0].mcpServers.length, 2);
    assert.equal(readdirSync(join(dir, "data/credentials")).length, 3);
    assert.doesNotMatch(readFileSync(file, "utf8"), /fake-|synthetic/);
  }));
test("before first save ACP discovery does not claim storage, and a discarded bot leaves no workspace", async (t) =>
  isolated("fio-first-", async (dir) => {
    const file = fixture(dir);
    t.mock.method(console, "log", () => {});
    const { AcpAgent } = await import("../src/agents/acp.js");
    const start = t.mock.method(AcpAgent, "start", async () => ({
      async newSession() {
        return { sessionId: "id", configOptions: [] };
      },
      configs() {
        return [
          {
            id: "model",
            type: "select",
            currentValue: "tiny",
            options: [{ name: "tiny", value: "tiny" }],
          },
        ];
      },
      async choose() {},
      async closeSession() {},
      async close() {},
    }));
    await listening(t, file);
    // Harness goes straight to model (one option) and then thinking (none).
    const startForm = ["2", "1", "1", "new", "2", "claude legacy", "1"];
    await session(file, ...startForm, "b", "b", "s");
    assert.equal(start.mock.callCount(), 2);
    assert.ok(!existsSync(join(dir, "data/bots/new")));
    await session(file, ...startForm, "3", "2", "fake-wa", ...apply);
    assert.equal(loadConfig(file).bots[0].agent.model, "tiny");
  }));
test("switches between named profiles without carrying provider overrides, refuses identity change and protects active profiles", async (t) =>
  isolated("fio-edit-", async (dir) => {
    const file = fixture(dir);
    const bin = join(dir, "data/harnesses/claude/node_modules/.bin");
    writeFileSync(
      join(bin, "claude"),
      "#!/bin/sh\nprintf '%s\\n' '{\"loggedIn\":true}'\nexit 0\n",
      { mode: 0o700 },
    );
    writeFileSync(
      join(bin, "claude-agent-acp"),
      `#!/bin/sh\nexec ${process.execPath} --import ${TSX} ${FAKE_AGENT}\n`,
      { mode: 0o700 },
    );
    const logs: string[] = [];
    t.mock.method(console, "log", (v: string) => logs.push(v));
    await listening(t, file);
    await session(file, ...profiles, ...telegram, ...apply);
    const previous = loadConfig(file).bots[0];
    const original = readFileSync(file, "utf8");
    // A different Telegram bot prompts for confirmation and cancelling leaves config unchanged.
    await session(
      file,
      "2",
      "2",
      "1",
      "2",
      "1",
      "999:different",
      "n",
      "b",
      "b",
      "s",
    );
    assert.equal(readFileSync(file, "utf8"), original);
    assert.match(logs.join(" "), /Telegram bot identity changed/);
    assert.match(logs.join(" "), /Telegram token change discarded/);
    // Remove account (two Claude accounts) refuses the bound one.
    await session(file, "1", "3", "1", "s", "2", "2", "1", "1", "2", ...apply);
    const edited = loadConfig(file).bots[0];
    assert.notEqual(
      edited.agent.env.FIO_PROFILE,
      previous.agent.env.FIO_PROFILE,
    );
    assert.match(logs.join(" "), /in use/);
    assert.ok(edited.channel && previous.channel);
    assert.equal(edited.channel.tokenEnv, previous.channel.tokenEnv);
    // Confirming a different Telegram bot saves the new token and reserves the previous ref.
    await session(
      file,
      "2",
      "2",
      "1",
      "2",
      "1",
      "999:different",
      "y",
      "",
      "s",
      "s",
      "s",
    );
    const replaced = loadConfig(file).bots[0];
    assert.ok(replaced.channel?.tokenEnv && edited.channel?.tokenEnv);
    assert.notEqual(replaced.channel.tokenEnv, edited.channel.tokenEnv);
    assert.equal(
      readSecret(join(dir, "data"), replaced.channel.tokenEnv),
      "999:different",
    );
    assert.ok(
      (parse(readFileSync(file, "utf8")).reserved_token_envs ?? []).includes(
        edited.channel.tokenEnv,
      ),
    );
  }));
test("managed MCP credentials stay with the original bot on a piped duplicate", async (t) =>
  isolated("fio-copy-", async (dir) => {
    const file = fixture(dir);
    t.mock.method(console, "log", () => {});
    await listening(t, file);
    await session(
      file,
      ...telegramLegacy,
      "4",
      "1",
      "fake-composio",
      "s",
      ...apply,
    );
    const lines = [
      "duplicate",
      "one",
      "another",
      "ANOTHER_CHANNEL",
      "42",
      "",
      "",
      "quit",
    ];
    await administer(file, async () => {
      assert.ok(lines.length);
      return lines.shift()!;
    });
    const config = loadConfig(file);
    assert.equal(config.bots[0].mcpServers.length, 1);
    assert.deepEqual(config.bots[1].mcpServers, []);
  }));
test("a stale or locked config does not publish new credentials", async (t) =>
  isolated("fio-lock-", async (dir) => {
    const file = fixture(dir);
    const output: string[] = [];
    t.mock.method(console, "log", (v: string) => output.push(v));
    await listening(t, file);
    await session(file, ...telegramLegacy, ...apply);
    const path = join(dir, "data/credentials");
    const before = readdirSync(path);
    mkdirSync(file + ".lock");
    // The failed apply keeps drafts at the root; the next prompt has no input.
    await assert.rejects(
      session(file, "2", "2", "1", "2", "1", "123:rotation", "42", ...apply),
      /Missing input for Choice/,
    );
    assert.match(
      output.join("\n"),
      /Fio was not restarted\. Unsaved drafts are kept\./,
    );
    assert.deepEqual(readdirSync(path), before);
  }));
test("rejects retired names, occupied storage and shortcut-name ambiguity before requesting credentials", async (t) =>
  isolated("fio-protected-", async (dir) => {
    const file = fixture(dir);
    t.mock.method(console, "log", () => {});
    writeFileSync(
      file,
      stringify({ bots: [], retired_bots: [{ name: "gone", paths: [] }] }),
    );
    mkdirSync(join(dir, "data/bots/busy"), { recursive: true });
    writeFileSync(join(dir, "data/bots/busy/history"), "keep");
    await listening(t, file);
    // At the name prompt b is a plain name, never a shortcut.
    await session(
      file,
      "2",
      "1",
      "1",
      "gone",
      "busy",
      "b",
      "2",
      "claude legacy",
      "3",
      "2",
      "fake-wa",
      ...apply,
    );
    assert.equal(loadConfig(file).bots[0].name, "b");
    assert.equal(
      readFileSync(join(dir, "data/bots/busy/history"), "utf8"),
      "keep",
    );
  }));
test("an implicit legacy bot name binds private MCP references to its effective name", async (t) =>
  isolated("fio-implicit-", async (dir) => {
    const file = fixture(dir);
    t.mock.method(console, "log", () => {});
    writeFileSync(
      file,
      stringify({
        bots: [{ channel: { type: "console" }, agent: { command: "fixture" } }],
      }),
    );
    await listening(t, file);
    await session(
      file,
      "2",
      "2",
      "1",
      "3",
      "1",
      "fake-composio",
      "s",
      ...apply,
    );
    assert.equal(loadConfig(file).bots[0].mcpServers.length, 1);
  }));

for (const reject of [false, true])
  test(`first root s waits for authenticated startup, rejection=${reject}`, async (t) =>
    isolated("fio-init-", async (dir) => {
      const file = fixture(dir),
        output: string[] = [];
      t.mock.method(console, "log", (v: string) => output.push(v));
      let calls = 0;
      const saved = session(
        file,
        ...profiles,
        "2",
        "1",
        "1",
        "one",
        "2",
        "1",
        "s",
        "3",
        "1",
        "123:synthetic",
        "42",
        ...apply,
      ).then(
        () => true,
        () => false,
      );
      for (let n = 0; !existsSync(file) && n < 100; n++) await delay(10);
      const config = loadConfig(file);
      assert.ok(config.bots[0].channel);
      assert.equal(
        readSecret(config.dataDir, config.bots[0].channel.tokenEnv!),
        "123:synthetic",
      );
      assert.ok(
        output.includes(
          "Choose a name, harness, and either a gateway or at least one Team tag before saving.",
        ),
      );
      await delay(150);
      assert.ok(!output.includes("Fio restarted."));
      const server = await listenRestart(file, config.dataDir, async () => {
        calls++;
        if (reject) throw new Error("private failure");
      });
      try {
        assert.equal(await saved, !reject);
        assert.equal(calls, 1);
        assert.equal(output.includes("Fio restarted."), !reject);
        assert.doesNotMatch(output.join(" "), /synthetic|private failure/);
      } finally {
        server.close();
      }
    }));
