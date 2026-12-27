import { fixture as waFixture, other as waOther } from "./wa-fixture.js";
import { temporaryText, privateText } from "../src/memory/temporary.js";
import { harnessPickerMenu } from "../src/channels/telegram-menu.js";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { AcpAgent, AgentExited } from "../src/agents/acp.js";
import { McpOauthProxy } from "../src/agents/mcp-proxy.js";
import { AgentTimeout } from "../src/agents/errors.js";
import type {
  Channel,
  InboundMessage,
  InlineKeyboard,
} from "../src/channels/channel.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import { harness as installedHarness } from "../src/harnesses.js";
import {
  buildHarnessCatalog,
  formatHarnessList,
  resolveHarnessSelection,
} from "../src/harness-selector.js";
import {
  checkClaudeAuth,
  currentHarness,
  describeHarnesses,
  HarnessSwitchError,
  prepareSwitch,
} from "../src/harness-switch.js";
import { inspectConfig, parseConfig } from "../src/config.js";
import { run as runMain } from "../src/main.js";
import { RestartUnknown } from "../src/restart.js";
import { harnessDraft, listProfiles, profileMenu } from "../src/profiles.js";
import { CONTINUITY_INTRO } from "../src/memory/automatic.js";
import { Relay } from "../src/relay.js";
import { REACTION_INSTRUCTION } from "../src/relay/reaction.js";
import { Store } from "../src/store.js";
import { saveWeb } from "../src/web/config.js";
import { FAKE_AGENT, FakeChannel, TSX, withDir } from "./helpers.js";

/** Splits the one-time recent-history block from the rest of a prompt. */
function splitHistory(text: string) {
  if (!text.startsWith(CONTINUITY_INTRO)) return { history: "", rest: text };
  const end = text.indexOf("\n\n");
  return { history: text.slice(0, end), rest: text.slice(end + 2) };
}

/** Prompt text with any recent-history block removed. */
function promptBodyText(line: { params: any }) {
  return ((line.params.prompt ?? []) as Array<{ text?: string }>)
    .map((block) => splitHistory(block.text ?? "").rest)
    .join("");
}

test("sessions and chat model choices are isolated per harness profile and survive restart", async () => {
  await withDir("fio-switch-store-", async (dir) => {
    const file = join(dir, "fio.sqlite");
    // A database written before profiles were tracked.
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE chat_preferences (bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      model TEXT, effort TEXT, PRIMARY KEY (bot, chat_id));
      CREATE TABLE sessions (id INTEGER PRIMARY KEY, bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      session_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, context_used INTEGER,
      context_size INTEGER, ended_at INTEGER, end_reason TEXT);
      INSERT INTO chat_preferences VALUES ('bot','42','gpt-x','high');
      INSERT INTO sessions (bot, chat_id, session_id, created_at, last_used_at) VALUES ('bot','42','codex-1',1,1);`);
    legacy.close();

    let store = new Store(file);
    // The harness configured at upgrade inherits existing rows.
    store.bindHarness("bot", "profile:codex");
    assert.equal(store.activeSession("bot", "42")?.session_id, "codex-1");
    assert.deepEqual(store.preferences("bot", "42"), {
      model: "gpt-x",
      effort: "high",
    });

    store.bindHarness("bot", "profile:claude");
    assert.equal(store.activeSession("bot", "42"), undefined);
    assert.deepEqual(store.preferences("bot", "42"), {});
    store.startSession("bot", "42", "claude-1", 2);
    store.savePreferences("bot", "42", { model: "sonnet" });
    store.resetPreferences("bot", "43", 3);

    store.bindHarness("bot", "profile:codex");
    // Starting a Claude session never ended the Codex one.
    assert.equal(store.activeSession("bot", "42")?.session_id, "codex-1");
    assert.equal(store.preferences("bot", "42").model, "gpt-x");
    store.close();

    store = new Store(file);
    store.bindHarness("bot", "profile:claude");
    assert.equal(store.activeSession("bot", "42")?.session_id, "claude-1");
    assert.deepEqual(store.preferences("bot", "42"), { model: "sonnet" });
    store.resetPreferences("bot", "42", 4);
    assert.equal(store.activeSession("bot", "42"), undefined);
    store.bindHarness("bot", "profile:codex");
    // /model reset starts the chat over on every account, so Codex cannot
    // resume history from before it. Choices stay per account.
    assert.equal(store.activeSession("bot", "42"), undefined);
    assert.equal(store.preferences("bot", "42").effort, "high");
    // Another bot is unaffected by either binding.
    store.startSession("other", "42", "o-1", 5);
    assert.equal(store.activeSession("other", "42")?.session_id, "o-1");
    store.close();
  });
});

// ---------------------------------------------------------------------------
// Fixture: managed accounts (Codex "work", Claude "personal", Pi "pocket")
// whose installed adapters are the fake ACP agent. Each account HOME holds
// synthetic knobs: `auth` (signed in), `info`, `reject-mcp`, `http`.

type LogLine = { pid: number; method: string; params: any };
const WORK = "11111111-1111-4111-8111-111111111111";
const PERSONAL = "22222222-2222-4222-8222-222222222222";
const POCKET = "33333333-3333-4333-8333-333333333333";

export function world(dir: string, extra: Record<string, unknown> = {}) {
  const dataDir = join(dir, "data");
  mkdirSync(join(dir, "work"));
  for (const preset of ["codex", "claude", "pi"]) {
    const h = installedHarness(dataDir, preset);
    mkdirSync(h.binDir, { recursive: true });
    const script = [
      "#!/bin/sh",
      '[ -z "$CODEX_HOME" ] || [ -d "$CODEX_HOME" ] || exit 1',
      '[ -f "$HOME/auth" ] || [ -f "$HOME/acp-accept-unauth" ] || export FAKE_AUTH_REQUIRED=1',
      '[ -f "$HOME/info" ] && export FAKE_AGENT_INFO="$(cat "$HOME/info")"',
      '[ -f "$HOME/reject-mcp" ] && export FAKE_REJECT_MCP=1',
      '[ -f "$HOME/http" ] && export FAKE_HTTP=1',
      "export FAKE_OPTIONS=full",
      `export FAKE_AGENT_LOG=${join(dir, preset + ".jsonl")}`,
      `export FAKE_AGENT_STATE=${join(dir, "state-" + preset)}`,
      `exec ${process.execPath} --import ${TSX} ${FAKE_AGENT}`,
      "",
    ].join("\n");
    writeFileSync(h.agent.command, script, { mode: 0o700 });
    const cliScript =
      preset === "claude"
        ? [
            "#!/bin/sh",
            `printf '%s\\n' "$PWD|$*|$HOME|$CLAUDE_CONFIG_DIR|$FIO_PROFILE|$BOT_TOKEN" >> ${join(dir, "claude-cli.log")}`,
            'if [ -f "$HOME/claude-auth-hang" ]; then sleep 30; exit 0; fi',
            'if [ -f "$HOME/claude-auth-bad" ]; then printf \'%s\\n\' "not-json synthetic-secret"; exit 0; fi',
            "if [ -f \"$HOME/claude-auth-exit1-true\" ]; then printf '%s\\n' '{\"loggedIn\":true}'; exit 1; fi",
            'if [ -f "$HOME/claude-auth-string-true" ]; then printf \'%s\\n\' \'{"loggedIn":"true"}\'; exit 0; fi',
            "if [ -f \"$HOME/auth\" ]; then printf '%s\\n' '{\"loggedIn\":true}'; exit 0; fi",
            "printf '%s\\n' '{\"loggedIn\":false}'",
            "exit 1",
            "",
          ].join("\n")
        : "#!/bin/sh\nexit 0\n";
    writeFileSync(join(h.binDir, preset), cliScript, {
      mode: 0o700,
    });
  }
  const ids = {
    work: "11111111-1111-4111-8111-111111111111",
    personal: "22222222-2222-4222-8222-222222222222",
    pocket: "33333333-3333-4333-8333-333333333333",
  };
  mkdirSync(join(dataDir, "profiles"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dataDir, "profiles", "index.json"),
    JSON.stringify([
      { name: "work", preset: "codex", id: ids.work },
      { name: "personal", preset: "claude", id: ids.personal },
      { name: "pocket", preset: "pi", id: ids.pocket },
    ]),
  );
  for (const id of Object.values(ids)) {
    mkdirSync(join(dataDir, "profiles", id), { mode: 0o700 });
    writeFileSync(join(dataDir, "profiles", id, "auth"), "synthetic");
  }
  const work = listProfiles(dataDir, []).find((p) => p.name === "work")!;
  const file = join(dir, "fio.yaml");
  const yaml =
    "# keep this comment\n" +
    stringify({
      bots: [
        {
          name: "test",
          channel: {
            type: "telegram",
            token_env: "BOT_TOKEN",
            allowed_user_ids: [42],
          },
          agent: {
            command: work.agent.command,
            args: work.agent.args,
            env: work.agent.env,
            cwd: join(dir, "work"),
            model: "deep",
            effort: "high",
            idle_exit_minutes: 7,
          },
          ...extra,
        },
      ],
    });
  writeFileSync(file, yaml);
  const home = (name: keyof typeof ids) => join(dataDir, "profiles", ids[name]);
  const log = (preset: string): LogLine[] => {
    const path = join(dir, preset + ".jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogLine);
  };
  return { dataDir, file, yaml, home, log, env: { PATH: process.env.PATH } };
}

test("a validated switch changes only the bot's harness and restores each profile's defaults", async () => {
  await withDir("fio-switch-", async (dir) => {
    const w = world(dir, {
      mcp_servers: [{ name: "local", command: "/bin/true" }],
    });
    let restarts = 0;
    const options = {
      configFile: w.file,
      bot: "test",
      env: w.env,
      restart: async () => void restarts++,
    };
    const listing = describeHarnesses(options);
    assert.match(listing, /Codex\n• codex \(current\)/);
    assert.match(listing, /Claude Code\n• claude\b/);
    assert.match(listing, /Pi\n• pi\b/);
    assert.doesNotMatch(listing, /\bwork\b|\bpersonal\b|\bpocket\b/);
    assert.doesNotMatch(listing, /codex-default|claude-default|pi-default/);
    assert.match(listing, /\/harness use <harness>/);

    const pending = await prepareSwitch({ ...options, target: "Claude" });
    // Nothing durable happens during validation.
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.equal(restarts, 0);
    assert.match(await pending.apply(), /claude \(Claude Code\)/);
    assert.equal(restarts, 1);

    const after = parse(readFileSync(w.file, "utf8")).bots[0];
    const before = parse(w.yaml).bots[0];
    assert.match(readFileSync(w.file, "utf8"), /^# keep this comment/);
    assert.deepEqual(after.channel, before.channel);
    assert.deepEqual(after.mcp_servers, before.mcp_servers);
    assert.equal(after.agent.cwd, before.agent.cwd);
    assert.equal(after.agent.idle_exit_minutes, 7);
    assert.equal(
      after.agent.env.FIO_PROFILE,
      "22222222-2222-4222-8222-222222222222",
    );
    assert.match(after.agent.command, /harnesses\/claude\//);
    // Codex model defaults are not carried to Claude.
    assert.equal(after.agent.model, undefined);
    assert.equal(after.agent.effort, undefined);
    assert.ok(
      readdirSync(dir).some((name) => name.startsWith("fio.yaml.bak-")),
    );

    // Validation proved auth and MCP attachment without prompting the model.
    const claude = w.log("claude");
    assert.deepEqual(
      claude
        .filter((line) => line.method === "session/new")
        .map((line) => line.params.mcpServers.map((s: any) => s.name)),
      [[], ["fio-memory", "local"]],
    );
    assert.ok(!claude.some((line) => line.method === "session/prompt"));

    // Switching back restores the Codex defaults saved for that profile.
    assert.equal(
      await (await prepareSwitch({ ...options, target: "codex" })).apply(),
      "Harness switched to codex (Codex).",
    );
    const back = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(back.agent.model, "deep");
    assert.equal(back.agent.effort, "high");
    assert.deepEqual(back.agent.env, before.agent.env);
    assert.equal(restarts, 2);
  });
});

test("failed validation leaves configuration untouched and reports a specific secret-free error", async () => {
  await withDir("fio-switch-fail-", async (dir) => {
    const w = world(dir);
    let restarts = 0;
    const options = {
      configFile: w.file,
      bot: "test",
      env: w.env,
      restart: async () => void restarts++,
    };
    async function refused(target: string, match: RegExp) {
      await assert.rejects(prepareSwitch({ ...options, target }), (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, match);
        assert.doesNotMatch(error.message, /synthetic-secret/);
        return true;
      });
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    }
    await refused("nobody", /Unknown harness.*\/harness/);
    await refused("personal", /harness-first.*claude/i);
    await refused("codex", /Already using codex/);

    rmSync(join(w.home("personal"), "auth"));
    await refused("claude", /Authentication required.*fio login personal/);
    writeFileSync(join(w.home("personal"), "auth"), "synthetic");

    writeFileSync(join(w.home("personal"), "reject-mcp"), "");
    await refused("claude", /session\/new with MCP.*invalid parameters/i);
    rmSync(join(w.home("personal"), "reject-mcp"));

    // Unauthenticated Pi still fails with specific Pi login guidance.
    rmSync(join(w.home("pocket"), "auth"));
    await refused(
      "pi",
      /Authentication required for Pi profile pocket.*\/login in Pi/,
    );
    writeFileSync(join(w.home("pocket"), "auth"), "synthetic");
    assert.equal(restarts, 0);
  });
});

test("second session failures report only safe ACP categories without blaming MCP", async (t) => {
  await withDir("fio-switch-session-", async (dir) => {
    const w = world(dir);
    for (const [failure, expected] of [
      [
        new RequestError(-32603, "synthetic-secret"),
        /session\/new with MCP.*internal agent error/,
      ],
      [new RequestError(-32000, "synthetic-secret"), /fio login pocket/],
      [new AgentExited("synthetic-secret"), /exited during validation/],
      [new AgentTimeout("synthetic-secret"), /did not answer in time/],
      [
        new Error("no answer within synthetic-secret"),
        /session\/new with MCP.*ACP request failed/,
      ],
    ] as const) {
      const start = t.mock.method(AcpAgent, "start", async () => ({
        async newSession(_cwd: string, servers: unknown[]) {
          if (servers.length) throw failure;
          return { sessionId: "first" };
        },
        async closeSession() {},
        async close() {},
      }));
      await assert.rejects(
        prepareSwitch({
          configFile: w.file,
          bot: "test",
          env: w.env,
          target: "pi",
          restart: async () => {},
        }),
        (error) => {
          assert.ok(error instanceof HarnessSwitchError);
          assert.match(error.message, expected);
          assert.doesNotMatch(
            error.message,
            /synthetic-secret|rejected Fio's MCP/,
          );
          return true;
        },
      );
      start.mock.restore();
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    }
  });
});

test("HTTP MCP servers require a target advertising HTTP MCP support", async () => {
  await withDir("fio-switch-http-", async (dir) => {
    const w = world(dir, {
      mcp_servers: [
        { name: "remote", type: "http", url: "https://mcp.example.test/mcp" },
      ],
    });
    const options = {
      configFile: w.file,
      bot: "test",
      env: w.env,
      restart: async () => {},
    };
    await assert.rejects(
      prepareSwitch({ ...options, target: "claude" }),
      /does not support HTTP MCP/,
    );
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.ok(!w.log("claude").some((line) => line.method === "session/new"));
  });
});

test("a failed restart rolls back; concurrent, busy and stale switches are refused", async () => {
  await withDir("fio-switch-race-", async (dir) => {
    const w = world(dir);
    const base = { configFile: w.file, bot: "test", env: w.env };
    const failing = await prepareSwitch({
      ...base,
      target: "claude",
      restart: async () => {
        throw new Error("Could not start all bots.");
      },
    });
    await assert.rejects(failing.apply(), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(error.message, /restored/i);
      return true;
    });
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);

    const ok = { ...base, restart: async () => {} };
    const results = await Promise.allSettled([
      prepareSwitch({ ...ok, target: "claude" }),
      prepareSwitch({ ...ok, target: "claude" }),
    ]);
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.match(
      String((rejected[0] as PromiseRejectedResult).reason),
      /already in progress/,
    );
    for (const r of results) if (r.status === "fulfilled") r.value.cancel();

    await assert.rejects(
      prepareSwitch({ ...ok, target: "claude", busy: () => true }),
      /busy/i,
    );
    // A config edit between validation and apply is never overwritten.
    const pending = await prepareSwitch({ ...ok, target: "claude" });
    writeFileSync(w.file, w.yaml + "# edited\n");
    await assert.rejects(pending.apply(), /changed/i);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml + "# edited\n");
  });
});

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out: " + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("Telegram /harness switches Codex → Claude → Codex with isolated sessions and no replay", async () => {
  await withDir("fio-switch-relay-", async (dir) => {
    const w = world(dir);
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel = new FakeChannel("telegram");
    const quiet = () => {};
    let restarts = 0;
    let relay: Relay;
    const make = async () => {
      const config = parseConfig(readFileSync(w.file, "utf8"), {
        baseDir: dir,
        env: w.env,
        configFile: w.file,
      });
      const next = new Relay({
        bot: config.bots[0],
        allBots: config.bots,
        channel,
        store,
        env: w.env,
        log: { info: quiet, warn: quiet, error: quiet },
        harness: { configFile: w.file, restart },
      });
      await next.start();
      return next;
    };
    // Mirrors `fio run`: wait for idle, stop every relay, start from YAML.
    async function restart() {
      restarts++;
      await relay.idle();
      await relay.stop();
      relay = await make();
    }
    relay = await make();
    const prompts = (preset: string) =>
      w.log(preset).filter((line) => line.method === "session/prompt");
    const texts = () => channel.texts().join("\n");
    // The old relay queues the result; its successor delivers it.
    async function delivered(match: RegExp) {
      const deadline = Date.now() + 20_000;
      while (!match.test(texts())) {
        if (Date.now() > deadline) throw new Error("not delivered: " + match);
        await relay.flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      // Only an authorized private chat may list or switch; never a group.
      await relay.receive({
        channel: "telegram",
        chatId: "-100",
        senderId: "42",
        messageId: "g1",
        text: "/harness use personal",
      });
      await channel.waitFor(/authorized users in a private Telegram chat/);

      await channel.push("first", "42");
      await channel.waitFor(/reply 1 to: first/);
      const codexSession = w
        .log("codex")
        .find(
          (line) =>
            line.method === "session/new" && line.params.mcpServers.length,
        )!;
      assert.ok(codexSession);

      await channel.push("/harness", "42");
      await channel.waitFor(/• work \(current\)/);

      await channel.push("/harness use claude", "42");
      await until(() => restarts === 1, "first restart");
      await delivered(/Harness switched to personal\./);

      await channel.push("second", "42");
      await channel.waitFor(/reply 1 to: second/);
      assert.equal(prompts("claude").length, 1);
      // Claude's first prompt carries Codex's turns as bounded history.
      const handed = splitHistory(
        prompts("claude")[0].params.prompt[0].text,
      ).history;
      assert.match(handed, /"first"/);
      assert.match(handed, /reply 1 to: first/);

      // A busy bot refuses to switch instead of interrupting the turn.
      await channel.push("SLOW", "42");
      await until(() => prompts("claude").length === 2, "slow turn");
      await channel.push("/harness use codex", "42");
      await channel.waitFor(/busy/i);
      await channel.push("/stop", "42");
      await relay.idle();

      await channel.push("/harness use codex", "42");
      await until(() => restarts === 2, "second restart");
      await delivered(/Harness switched to work\./);

      await channel.push("third", "42");
      await until(() => prompts("codex").length === 2, "codex resumed");
      // Codex resumed its own session; Claude never saw Codex's session.
      const load = w
        .log("codex")
        .find((line) => line.method === "session/load");
      assert.ok(load, "codex session was loaded, not recreated");
      assert.deepEqual(
        prompts("codex").map((line) => line.params.sessionId),
        [load.params.sessionId, load.params.sessionId],
      );
      assert.ok(
        !w.log("claude").some((line) => line.method === "session/load"),
      );
      // No /harness command reached an agent. Earlier messages appear only in
      // the history block, never again as a message to answer.
      const all = [...prompts("codex"), ...prompts("claude")];
      assert.doesNotMatch(
        all.map((line) => JSON.stringify(line.params.prompt)).join("\n"),
        /\/harness/,
      );
      const sent = all.map(promptBodyText).join("\n");
      assert.equal(sent.match(/first/g)?.length, 1);
      assert.equal(restarts, 2);
      assert.doesNotMatch(texts(), /synthetic-secret/);
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("fio setup harness lists and switches with the same validation as Telegram", async () => {
  await withDir("fio-switch-cli-", async (dir) => {
    const w = world(dir);
    const cli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/main.ts",
          "setup",
          "harness",
          "--config",
          w.file,
          "--bot",
          "test",
          ...args,
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } },
      );
    const listed = cli("--list");
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Codex\n• codex \(current\)/);

    rmSync(join(w.home("personal"), "auth"));
    const denied = cli("--use", "claude");
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /Authentication required.*fio login personal/);
    assert.doesNotMatch(denied.stderr + denied.stdout, /synthetic-secret/);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);

    writeFileSync(join(w.home("personal"), "auth"), "synthetic");
    const switched = cli("--use", "claude");
    assert.equal(switched.status, 0, switched.stderr);
    // No running instance: the saved change applies at the next start.
    assert.match(switched.stdout, /switched to claude.*Start Fio to apply/);
    assert.match(cli("--list").stdout, /Claude Code\n• claude \(current\)/);
    assert.equal(cli("--use", "claude", "--list").status, 1);
    assert.equal(cli("--legacy").status, 1);
  });
});

test("pi-acp 0.0.36 works without configured MCP with accurate warning and keeps shared memory files", async () => {
  await withDir("fio-switch-pi-ok-", async (dir) => {
    const w = world(dir);
    const pkg = join(w.dataDir, "harnesses/pi/node_modules/pi-acp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"version":"0.0.36"}');
    // Even when agentInfo reports another name, installed pi-acp 0.0.36 is detected.
    writeFileSync(join(w.home("pocket"), "info"), "pi-coding-agent@1.0.0");
    const memoryDir = join(w.dataDir, "bots", "test", "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "MEMORY.md"), "# Memory\n- keep me\n");
    writeFileSync(join(memoryDir, "PROFILE.md"), "# Profile\n- owner note\n");

    const pending = await prepareSwitch({
      configFile: w.file,
      bot: "test",
      env: w.env,
      target: "pi",
      restart: async () => {},
    });
    assert.equal(pending.warnings.length, 1);
    assert.match(
      pending.warnings[0]!,
      /pi-acp 0\.0\.36 does not forward MCP servers.*fio-memory.*fio-web.*fio-schedule.*fio-files.*shared memory files are kept/i,
    );
    const summary = await pending.apply();
    assert.match(summary, /Harness switched to pi \(Pi\)\./);
    assert.match(summary, /pi-acp 0\.0\.36 does not forward MCP servers/);
    assert.match(summary, /shared memory files are kept/i);

    const after = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(after.agent.env.FIO_PROFILE, POCKET);
    assert.equal(after.agent.env.HOME, w.home("pocket"));
    assert.equal(
      after.agent.env.PI_CODING_AGENT_DIR,
      join(w.home("pocket"), ".pi/agent"),
    );
    // Shared memory files stay untouched on disk.
    assert.equal(
      readFileSync(join(memoryDir, "MEMORY.md"), "utf8"),
      "# Memory\n- keep me\n",
    );
    assert.equal(
      readFileSync(join(memoryDir, "PROFILE.md"), "utf8"),
      "# Profile\n- owner note\n",
    );
  });
});

test("pi-acp 0.0.36 rejects configured MCP servers (Executor HTTP or stdio) before switch", async () => {
  for (const [label, mcp_servers] of [
    ["stdio", [{ name: "local", command: "/bin/true" }]],
    [
      "http",
      [{ name: "executor", type: "http", url: "https://mcp.example.test/mcp" }],
    ],
  ] as const) {
    await withDir(`fio-switch-pi-mcp-${label}-`, async (dir) => {
      const w = world(dir, { mcp_servers });
      const pkg = join(w.dataDir, "harnesses/pi/node_modules/pi-acp");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), '{"version":"0.0.36"}');
      writeFileSync(join(w.home("pocket"), "info"), "pi-coding-agent@1.0.0");
      await assert.rejects(
        prepareSwitch({
          configFile: w.file,
          bot: "test",
          env: w.env,
          target: "pi",
          restart: async () => {},
        }),
        /pi-acp 0\.0\.36 does not forward MCP servers.*configured MCP/i,
      );
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      assert.ok(!w.log("pi").some((line) => line.method === "session/new"));
    });
  }
});

test("the live Codex → Claude → Codex smoke is opt-in and does nothing by default", () => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "test/smoke/harness-switch-live.ts"],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /opt-in/);
  assert.equal(result.stdout, "");
});

test("an unconfirmed restart keeps the switched configuration and reports an unknown outcome", async () => {
  await withDir("fio-switch-unknown-", async (dir) => {
    const w = world(dir);
    const base = { configFile: w.file, bot: "test", env: w.env };
    const pending = await prepareSwitch({
      ...base,
      target: "claude",
      restart: async () => {
        throw new RestartUnknown("Restart timed out.");
      },
    });
    await assert.rejects(pending.apply(), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(error.message, /unknown.*logs/i);
      return true;
    });
    // The running instance may already use the new harness: never roll back.
    const saved = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(saved.agent.env.FIO_PROFILE, PERSONAL);
    // The lock was released.
    (
      await prepareSwitch({ ...base, target: "codex", restart: async () => {} })
    ).cancel();
  });
});

test("a database failure after validation changes nothing and releases the lock", async () => {
  await withDir("fio-switch-db-", async (dir) => {
    const w = world(dir);
    let restarts = 0;
    const options = {
      configFile: w.file,
      bot: "test",
      env: w.env,
      restart: async () => void restarts++,
    };
    const pending = await prepareSwitch({ ...options, target: "claude" });
    rmSync(join(w.dataDir, "fio.sqlite"), { force: true });
    mkdirSync(join(w.dataDir, "fio.sqlite"));
    await assert.rejects(pending.apply(), HarnessSwitchError);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.equal(restarts, 0);
    rmSync(join(w.dataDir, "fio.sqlite"), { recursive: true });
    (await prepareSwitch({ ...options, target: "claude" })).cancel();
  });
});

test("custom agent environment variables are never dropped by a switch", async () => {
  await withDir("fio-switch-env-", async (dir) => {
    const w = world(dir);
    const doc = parse(w.yaml);
    doc.bots[0].agent.env.HTTPS_PROXY = "http://synthetic-secret.test";
    const yaml = stringify(doc);
    writeFileSync(w.file, yaml);
    await assert.rejects(
      prepareSwitch({
        configFile: w.file,
        bot: "test",
        env: w.env,
        target: "claude",
        restart: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /agent\.env/);
        assert.doesNotMatch(error.message, /synthetic-secret|HTTPS_PROXY/);
        return true;
      },
    );
    assert.equal(readFileSync(w.file, "utf8"), yaml);
  });
});

test("an offline switch attributes legacy sessions and preferences to the outgoing profile", async () => {
  await withDir("fio-switch-legacy-", async (dir) => {
    const w = world(dir);
    const legacy = new DatabaseSync(join(w.dataDir, "fio.sqlite"));
    legacy.exec(`CREATE TABLE chat_preferences (bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      model TEXT, effort TEXT, PRIMARY KEY (bot, chat_id));
      CREATE TABLE sessions (id INTEGER PRIMARY KEY, bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      session_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, context_used INTEGER,
      context_size INTEGER, ended_at INTEGER, end_reason TEXT);
      INSERT INTO chat_preferences VALUES ('test','42','gpt-x','high');
      INSERT INTO sessions (bot, chat_id, session_id, created_at, last_used_at) VALUES ('test','42','codex-1',1,1);`);
    legacy.close();
    const options = {
      configFile: w.file,
      bot: "test",
      env: w.env,
      restart: async () => {},
    };
    // Two offline switches before Fio runs again.
    await (await prepareSwitch({ ...options, target: "claude" })).apply();
    await (await prepareSwitch({ ...options, target: "pi" })).apply();

    const store = new Store(join(w.dataDir, "fio.sqlite"));
    try {
      store.bindHarness("test", "profile:" + POCKET);
      assert.equal(store.activeSession("test", "42"), undefined);
      assert.deepEqual(store.preferences("test", "42"), {});
      store.bindHarness("test", "profile:" + WORK);
      assert.equal(store.activeSession("test", "42")?.session_id, "codex-1");
      assert.deepEqual(store.preferences("test", "42"), {
        model: "gpt-x",
        effort: "high",
      });
    } finally {
      store.close();
    }
  });
});

async function relayFor(dir: string, w: ReturnType<typeof world>) {
  const config = parseConfig(readFileSync(w.file, "utf8"), {
    baseDir: dir,
    env: w.env,
    configFile: w.file,
  });
  const store = new Store(join(w.dataDir, "fio.sqlite"));
  const channel = new FakeChannel("telegram");
  const quiet = () => {};
  let restarts = 0;
  const relay = new Relay({
    bot: config.bots[0],
    allBots: config.bots,
    channel,
    store,
    env: w.env,
    log: { info: quiet, warn: quiet, error: quiet },
    harness: { configFile: w.file, restart: async () => void restarts++ },
  });
  await relay.start();
  return {
    relay,
    channel,
    restarts: () => restarts,
    async close() {
      await relay.stop();
      store.close();
    },
  };
}

test("/harness recovery reviews local accounts without probing, switching or prompting", async () => {
  await withDir("fio-recovery-", async (dir) => {
    const w = world(dir);
    const r = await relayFor(dir, w);
    try {
      await r.channel.push("/harness recovery");
      await r.relay.idle();
      const review = r.channel.texts()[0]!;
      assert.match(review, /No recent ACP quota signal/);
      assert.match(review, /Current harness: work \(Codex\)/);
      assert.match(
        review,
        /not checked\): personal \(Claude Code\), pocket \(Pi\)/,
      );
      assert.match(review, /billing.*history.*memory/);
      assert.doesNotMatch(review, /profile:|FIO_PROFILE|Validated/);
      assert.ok(!review.includes(WORK) && !review.includes(dir));
      await r.channel.push("/harness recovery use claude");
      await r.relay.idle();
      assert.match(r.channel.texts().at(-1)!, /Usage: \/harness/);
      assert.equal(r.restarts(), 0);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      assert.equal(existsSync(join(dir, "claude-cli.log")), false);
      for (const name of ["codex", "claude", "pi"])
        assert.deepEqual(w.log(name), []);
    } finally {
      await r.close();
    }
  });
});

test("Telegram /harness is refused on a bot shared by several authorized users", async () => {
  await withDir("fio-switch-shared-", async (dir) => {
    const w = world(dir, {
      channel: {
        type: "telegram",
        token_env: "BOT_TOKEN",
        allowed_user_ids: [42, 43],
      },
    });
    const r = await relayFor(dir, w);
    try {
      await r.channel.push("/harness", "42");
      await r.channel.waitFor(/one authorized user.*fio setup harness/s);
      await r.channel.push("/harness recovery", "42");
      await r.channel.push("/harness use claude", "42");
      await r.relay.idle();
      await r.relay.flush();
      assert.doesNotMatch(
        r.channel.texts().join("\n"),
        /claude|pi|Validated|Manual recovery/i,
      );
      assert.equal(r.restarts(), 0);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    } finally {
      await r.close();
    }
  });
});

test("a failed Telegram acknowledgement releases the switch lock", async () => {
  await withDir("fio-switch-say-", async (dir) => {
    const w = world(dir);
    const r = await relayFor(dir, w);
    const relay = r.relay as any;
    const say = relay.say.bind(relay);
    let failed = false;
    relay.say = (chat: unknown, text: string, ...rest: unknown[]) => {
      if (!failed && /^Validated/.test(text)) {
        failed = true;
        throw new Error("synthetic database failure");
      }
      return say(chat, text, ...rest);
    };
    try {
      await r.channel.push("/harness use claude", "42");
      await until(() => failed, "acknowledgement attempted");
      await r.relay.idle();
      await r.channel.push("/harness use claude", "42");
      await until(() => r.restarts() === 1, "second attempt applied");
      assert.doesNotMatch(r.channel.texts().join("\n"), /already in progress/);
    } finally {
      await r.close();
    }
  });
});

test("managed Claude target fails closed when claude auth status --json reports loggedIn false even if ACP accepts", async () => {
  await withDir("fio-switch-claude-auth-", async (dir) => {
    const w = world(dir);
    // Reproduce claude-agent-acp 0.117.1: empty/unauth HOME where ACP initialize & session/new succeed.
    rmSync(join(w.home("personal"), "auth"));
    writeFileSync(join(w.home("personal"), "acp-accept-unauth"), "");
    const env = { ...w.env, BOT_TOKEN: "synthetic-secret-token" };
    let restarts = 0;
    const options = {
      configFile: w.file,
      bot: "test",
      env,
      target: "claude",
      restart: async () => void restarts++,
    };

    await assert.rejects(prepareSwitch(options), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(
        error.message,
        /Authentication required for Claude Code profile personal\. Run fio login personal\./,
      );
      assert.doesNotMatch(error.message, /synthetic-secret/);
      return true;
    });
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.equal(restarts, 0);

    // Verify exact args, cwd and filtered agentEnv (no channel token leaked).
    const cliLog = readFileSync(join(dir, "claude-cli.log"), "utf8")
      .trim()
      .split("\n");
    assert.equal(cliLog.length, 1);
    assert.equal(
      cliLog[0],
      `${join(dir, "work")}|auth status --json|${w.home("personal")}|${join(w.home("personal"), ".claude")}|${PERSONAL}|`,
    );

    // Malformed output fails closed and never leaks CLI stdout/stderr.
    writeFileSync(join(w.home("personal"), "claude-auth-bad"), "");
    await assert.rejects(prepareSwitch(options), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(
        error.message,
        /Authentication required.*fio login personal/,
      );
      assert.doesNotMatch(error.message, /synthetic-secret|not-json/);
      return true;
    });
    rmSync(join(w.home("personal"), "claude-auth-bad"));

    // Non-zero exit fails closed even if stdout says loggedIn: true.
    writeFileSync(join(w.home("personal"), "claude-auth-exit1-true"), "");
    await assert.rejects(prepareSwitch(options), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(
        error.message,
        /Authentication required.*fio login personal/,
      );
      return true;
    });
    rmSync(join(w.home("personal"), "claude-auth-exit1-true"));

    // Strict boolean loggedIn === true only ("true" string fails closed).
    writeFileSync(join(w.home("personal"), "claude-auth-string-true"), "");
    await assert.rejects(prepareSwitch(options), (error) => {
      assert.ok(error instanceof HarnessSwitchError);
      assert.match(
        error.message,
        /Authentication required.*fio login personal/,
      );
      return true;
    });
    rmSync(join(w.home("personal"), "claude-auth-string-true"));

    // Once logged in, sibling claude returns {"loggedIn":true} and switch succeeds.
    writeFileSync(join(w.home("personal"), "auth"), "synthetic");
    const pending = await prepareSwitch(options);
    await pending.apply();
    assert.equal(restarts, 1);

    // Bounded timeout kills hanging CLI and fails closed.
    const claudeCmd = installedHarness(w.dataDir, "claude").agent.command;
    writeFileSync(join(w.home("personal"), "claude-auth-hang"), "");
    const timedOut = await checkClaudeAuth(
      claudeCmd,
      join(dir, "work"),
      {
        PATH: process.env.PATH ?? "",
        HOME: w.home("personal"),
      },
      150,
    );
    assert.equal(timedOut, "timeout");
    rmSync(join(w.home("personal"), "claude-auth-hang"));

    // Missing sibling CLI fails closed.
    const missing = await checkClaudeAuth(
      join(dir, "missing", "claude-agent-acp"),
      join(dir, "work"),
      { PATH: process.env.PATH ?? "" },
      500,
    );
    assert.equal(missing, "failed");
  });
});

test("reusable harness-first selector groups by harness, tags only multiple accounts, and keeps legacy explicit", async () => {
  await withDir("fio-switch-selector-", async (dir) => {
    const w = world(dir);
    const CLAUDE_WORK = "44444444-4444-4444-8444-444444444444";
    // Rename Codex's sole profile to "main" (so profile names stay globally unique)
    // and add a second named Claude account ("work") plus Gemini with NO named account.
    const indexFile = join(w.dataDir, "profiles", "index.json");
    const rows = JSON.parse(readFileSync(indexFile, "utf8"));
    rows[0].name = "main";
    rows.push({ name: "work", preset: "claude", id: CLAUDE_WORK });
    writeFileSync(indexFile, JSON.stringify(rows));
    mkdirSync(join(w.dataDir, "profiles", CLAUDE_WORK), { mode: 0o700 });
    writeFileSync(
      join(w.dataDir, "profiles", CLAUDE_WORK, "auth"),
      "synthetic",
    );

    const gemini = installedHarness(w.dataDir, "gemini");
    mkdirSync(gemini.binDir, { recursive: true });
    writeFileSync(
      gemini.agent.command,
      readFileSync(installedHarness(w.dataDir, "codex").agent.command, "utf8"),
      { mode: 0o700 },
    );
    writeFileSync(join(gemini.binDir, "gemini"), "#!/bin/sh\nexit 0\n", {
      mode: 0o700,
    });

    const profiles = listProfiles(w.dataDir, []);
    const catalog = buildHarnessCatalog(profiles);
    const listing = formatHarnessList(catalog, {
      bot: "test",
      currentKey: "profile:" + WORK,
    });
    // Grouped by harness; single-account harnesses omit account tags; multi-account Claude shows tags.
    assert.match(listing, /Codex\n• codex \(current\)/);
    assert.match(listing, /Claude Code\n• claude personal\n• claude work/);
    assert.match(listing, /Pi\n• pi\b/);
    // Gemini has no named account: never offered as an equivalent default choice.
    assert.doesNotMatch(
      listing,
      /Gemini CLI|gemini-default|codex-default|claude-default/,
    );
    assert.match(listing, /explicit selection: <harness> legacy/i);

    // Ambiguous bare "claude" refuses and lists both tagged choices.
    const ambiguous = resolveHarnessSelection(catalog, "claude");
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.match(ambiguous.message, /claude personal/);
      assert.match(ambiguous.message, /claude work/);
    }

    // Bare "gemini" with no named account never implicitly selects default.
    const implicitDefault = resolveHarnessSelection(catalog, "gemini");
    assert.equal(implicitDefault.ok, false);
    if (!implicitDefault.ok) {
      assert.match(implicitDefault.message, /No named Gemini CLI account/);
      assert.match(implicitDefault.message, /gemini legacy/);
    }

    // Bare profile/bot names are refused; harness-first is required.
    const bareProfile = resolveHarnessSelection(catalog, "personal");
    assert.equal(bareProfile.ok, false);
    if (!bareProfile.ok)
      assert.match(bareProfile.message, /harness-first.*claude personal/i);

    // Explicit tagged Claude accounts preserve original FIO_PROFILE UUIDs.
    const claudeWork = resolveHarnessSelection(catalog, "claude work");
    assert.equal(claudeWork.ok, true);
    if (claudeWork.ok) {
      assert.equal(claudeWork.choice.selector, "claude work");
      assert.equal(claudeWork.choice.agent.env.FIO_PROFILE, CLAUDE_WORK);
      assert.equal(claudeWork.choice.key, "profile:" + CLAUDE_WORK);
    }

    // Explicit legacy path resolves default account and still requires login validation.
    const geminiLegacy = resolveHarnessSelection(catalog, "gemini legacy");
    assert.equal(geminiLegacy.ok, true);
    if (geminiLegacy.ok) {
      assert.equal(geminiLegacy.choice.legacy, true);
      assert.equal(geminiLegacy.choice.key, "default:gemini");
      assert.equal(geminiLegacy.choice.agent.env.FIO_PROFILE, undefined);
    }
    const claudeLegacyFlag = resolveHarnessSelection(catalog, "claude", {
      legacy: true,
    });
    assert.equal(claudeLegacyFlag.ok, true);
    if (claudeLegacyFlag.ok) {
      assert.equal(claudeLegacyFlag.choice.key, "default:claude");
    }

    // Switching via prepareSwitch to "claude work" preserves its UUID and updates currentHarness.
    const options = {
      configFile: w.file,
      bot: "test",
      env: { ...w.env, HOME: join(dir, "default-home") },
      restart: async () => {},
    };
    mkdirSync(join(dir, "default-home"), { recursive: true });
    await (await prepareSwitch({ ...options, target: "claude work" })).apply();
    assert.equal(
      parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
      CLAUDE_WORK,
    );
    assert.equal(
      currentHarness(options),
      "Current harness: claude work — Claude Code",
    );

    // Explicit legacy Claude switch STILL fails closed without default-account login.
    await assert.rejects(
      prepareSwitch({ ...options, target: "claude legacy" }),
      /Authentication required for the Claude Code default account/,
    );

    // With default HOME signed in, explicit legacy path works and preserves default:<preset> identity.
    writeFileSync(join(dir, "default-home", "auth"), "synthetic");
    await (
      await prepareSwitch({ ...options, target: "claude", legacy: true })
    ).apply();
    const afterLegacy = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(afterLegacy.agent.env.FIO_PROFILE, undefined);
    assert.equal(
      currentHarness(options),
      "Current harness: claude legacy — Claude Code (legacy default account)",
    );
    assert.match(
      describeHarnesses(options),
      /claude legacy — legacy default account \(current\)/,
    );
  });
});

test("two bots sharing one Pi profile keep independent model, effort and sessions across switches and restart", async () => {
  await withDir("fio-switch-two-pi-", async (dir) => {
    const w = world(dir);
    // Mark installed pi-acp as 0.0.36 to exercise real Pi behavior without Executor.
    const pkg = join(w.dataDir, "harnesses/pi/node_modules/pi-acp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"version":"0.0.36"}');
    writeFileSync(join(w.home("pocket"), "info"), "pi-acp@0.0.36");

    const piProfile = listProfiles(w.dataDir, []).find(
      (p) => p.name === "pocket",
    )!;
    mkdirSync(join(dir, "work-alpha"));
    mkdirSync(join(dir, "work-beta"));
    writeFileSync(
      w.file,
      stringify({
        bots: [
          {
            name: "alpha",
            channel: {
              type: "telegram",
              token_env: "ALPHA_TOKEN",
              allowed_user_ids: [42],
            },
            agent: {
              command: piProfile.agent.command,
              args: [...piProfile.agent.args],
              env: { ...piProfile.agent.env },
              cwd: join(dir, "work-alpha"),
              model: "deep",
              effort: "high",
            },
          },
          {
            name: "beta",
            channel: {
              type: "telegram",
              token_env: "BETA_TOKEN",
              allowed_user_ids: [42],
            },
            agent: {
              command: piProfile.agent.command,
              args: [...piProfile.agent.args],
              env: { ...piProfile.agent.env },
              cwd: join(dir, "work-beta"),
              model: "tiny",
              effort: "low",
            },
          },
        ],
      }),
    );

    const quiet = () => {};
    const alphaChannel = new FakeChannel("telegram");
    const betaChannel = new FakeChannel("telegram");
    let store!: Store;
    let relays: Record<"alpha" | "beta", Relay>;

    const startAll = async () => {
      store = new Store(join(w.dataDir, "fio.sqlite"));
      const config = parseConfig(readFileSync(w.file, "utf8"), {
        baseDir: dir,
        env: w.env,
        configFile: w.file,
      });
      const make = async (
        bot: (typeof config.bots)[number],
        channel: FakeChannel,
      ) => {
        const relay = new Relay({
          bot,
          allBots: config.bots,
          channel,
          store,
          env: w.env,
          log: { info: quiet, warn: quiet, error: quiet },
          harness: { configFile: w.file, restart: restartAll },
        });
        await relay.start();
        return relay;
      };
      relays = {
        alpha: await make(config.bots[0]!, alphaChannel),
        beta: await make(config.bots[1]!, betaChannel),
      };
    };

    const stopAll = async () => {
      await Promise.all([relays.alpha.stop(), relays.beta.stop()]);
      store.close();
    };

    const restartAll = async () => {
      await Promise.all([relays.alpha.idle(), relays.beta.idle()]);
      await stopAll();
      await startAll();
    };

    await startAll();
    try {
      // Both bots run on the same Pi profile with independent sessions & chat preferences.
      await alphaChannel.push("hello alpha", "42");
      await alphaChannel.waitFor(/reply 1 to: hello alpha/);
      await betaChannel.push("hello beta", "42");
      await betaChannel.waitFor(/reply 1 to: hello beta/);

      const alphaPiSession = store.activeSession("alpha", "42")?.session_id;
      const betaPiSession = store.activeSession("beta", "42")?.session_id;
      assert.ok(alphaPiSession);
      assert.ok(betaPiSession);
      assert.notEqual(alphaPiSession, betaPiSession);

      // Save distinct per-chat model/effort overrides for each bot on the shared Pi profile.
      await alphaChannel.push("/model deep", "42");
      await alphaChannel.waitFor(/Model set to deep/);
      await alphaChannel.push("/thinking high", "42");
      await alphaChannel.waitFor(/Effort set to high/);
      await betaChannel.push("/model tiny", "42");
      await betaChannel.waitFor(/Model set to tiny/);
      await betaChannel.push("/thinking low", "42");
      await betaChannel.waitFor(/Effort set to low/);

      // Switch alpha: pi -> claude while beta stays on pi.
      const toClaude = await prepareSwitch({
        configFile: w.file,
        bot: "alpha",
        env: w.env,
        target: "claude",
        restart: restartAll,
      });
      await toClaude.apply();

      const midYaml = parse(readFileSync(w.file, "utf8")).bots;
      assert.equal(midYaml[0].agent.env.FIO_PROFILE, PERSONAL);
      assert.equal(midYaml[0].agent.model, undefined);
      assert.equal(midYaml[1].agent.env.FIO_PROFILE, POCKET);
      assert.equal(midYaml[1].agent.model, "tiny");
      assert.equal(midYaml[1].agent.effort, "low");

      // Alpha creates a Claude session; beta resumes its own Pi session after restart.
      await alphaChannel.push("alpha on claude", "42");
      await alphaChannel.waitFor(/reply 1 to: alpha on claude/);
      await alphaChannel.push("/model tiny", "42");
      await alphaChannel.waitFor(/Model set to tiny/);

      await betaChannel.push("beta still pi", "42");
      await betaChannel.waitFor(/reply 2 to: beta still pi/);
      assert.equal(
        store.activeSession("beta", "42")?.session_id,
        betaPiSession,
      );
      assert.deepEqual(store.preferences("beta", "42"), {
        model: "tiny",
        effort: "low",
      });

      // Switch beta: pi -> codex -> pi, and alpha: claude -> pi (with Pi 0.0.36 warning).
      await (
        await prepareSwitch({
          configFile: w.file,
          bot: "beta",
          env: w.env,
          target: "codex",
          restart: restartAll,
        })
      ).apply();
      await (
        await prepareSwitch({
          configFile: w.file,
          bot: "beta",
          env: w.env,
          target: "pi",
          restart: restartAll,
        })
      ).apply();
      const alphaBack = await prepareSwitch({
        configFile: w.file,
        bot: "alpha",
        env: w.env,
        target: "pi",
        restart: restartAll,
      });
      assert.match(
        await alphaBack.apply(),
        /pi-acp 0\.0\.36 does not forward MCP/,
      );

      // Full restart from disk (new Store + new Relays).
      await restartAll();

      // Independent YAML defaults restored per bot.
      const finalYaml = parse(readFileSync(w.file, "utf8")).bots;
      assert.equal(finalYaml[0].agent.env.FIO_PROFILE, POCKET);
      assert.equal(finalYaml[0].agent.model, "deep");
      assert.equal(finalYaml[0].agent.effort, "high");
      assert.equal(finalYaml[1].agent.env.FIO_PROFILE, POCKET);
      assert.equal(finalYaml[1].agent.model, "tiny");
      assert.equal(finalYaml[1].agent.effort, "low");

      // Independent chat overrides and sessions survive switches and restart.
      assert.deepEqual(store.preferences("alpha", "42"), {
        model: "deep",
        effort: "high",
      });
      assert.deepEqual(store.preferences("beta", "42"), {
        model: "tiny",
        effort: "low",
      });
      assert.equal(
        store.activeSession("alpha", "42")?.session_id,
        alphaPiSession,
      );
      assert.equal(
        store.activeSession("beta", "42")?.session_id,
        betaPiSession,
      );

      // Both bots resume their own Pi sessions on the next turn.
      await alphaChannel.push("alpha back on pi", "42");
      await alphaChannel.waitFor(/reply 2 to: alpha back on pi/);
      await betaChannel.push("beta back on pi", "42");
      await betaChannel.waitFor(/reply 3 to: beta back on pi/);

      const loadedIds = w
        .log("pi")
        .filter((line) => line.method === "session/load")
        .map((line) => line.params.sessionId);
      assert.ok(loadedIds.includes(alphaPiSession));
      assert.ok(loadedIds.includes(betaPiSession));
    } finally {
      await stopAll();
    }
  });
});

test("shutdown revokes the validation agent's MCP proxy before channel stop", (t) =>
  withDir("fio-switch-stop-", async (dir) => {
    const w = world(dir);
    const h = await relayFor(dir, w);
    const proxy = new McpOauthProxy();
    const request = new AbortController();
    let entered!: () => void, release!: () => void;
    const validating = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const start = t.mock.method(
      AcpAgent,
      "start",
      async ({ signal }: Parameters<typeof AcpAgent.start>[0]) => {
        signal?.addEventListener("abort", () => proxy.close());
        return {
          mcpProxy: proxy,
          async newSession(_cwd: string, servers: unknown[]) {
            if (servers.length) {
              proxy["active"].add(request);
              entered();
              await gate;
            }
            return { sessionId: "test" };
          },
          async closeSession() {},
          async close() {
            proxy.close();
          },
        };
      },
    );
    const stop = t.mock.method(h.channel, "stop", () => gate);
    await h.channel.push("/harness use pi");
    await validating;
    const closing = h.close();
    try {
      assert.equal(stop.mock.callCount(), 1);
      assert.ok(request.signal.aborted);
      assert.ok(start.mock.calls[0].arguments[0].signal?.aborted);
    } finally {
      release();
      await closing;
    }
    assert.equal(h.restarts(), 0);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
  }));

test("relay.stop during validation cancels switch without writing config or hitting a closed store", async () => {
  await withDir("fio-switch-stop-", async (dir) => {
    const w = world(dir);
    const claudeCli = join(
      installedHarness(w.dataDir, "claude").binDir,
      "claude",
    );
    const validating = join(dir, "validating");
    const release = join(dir, "release");
    writeFileSync(
      claudeCli,
      [
        "#!/bin/sh",
        `: > "${validating}"`,
        "i=0",
        `while [ ! -f "${release}" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done`,
        "printf '%s\\n' '{\"loggedIn\":true}'",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    const config = parseConfig(readFileSync(w.file, "utf8"), {
      baseDir: dir,
      env: w.env,
      configFile: w.file,
    });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel = new FakeChannel("telegram");
    const quiet = () => {};
    let restarts = 0;
    const relay = new Relay({
      bot: config.bots[0]!,
      allBots: config.bots,
      channel,
      store,
      env: w.env,
      log: { info: quiet, warn: quiet, error: quiet },
      harness: {
        configFile: w.file,
        restart: async () => {
          restarts++;
          throw new Error("Shutting down.");
        },
      },
    });
    await relay.start();

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      await channel.push("/harness use claude", "42");
      await until(() => existsSync(validating), "validation started");

      const stopping = relay.stop();
      writeFileSync(release, "");
      await stopping;
      store.close();
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(restarts, 0);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      assert.ok(
        !readdirSync(dir).some((name) => name.startsWith("fio.yaml.bak-")),
      );
      assert.ok(!existsSync(w.file + ".lock"));
      assert.deepEqual(rejections, []);

      const checkDb = new DatabaseSync(join(w.dataDir, "fio.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = checkDb
          .prepare("SELECT text FROM outbox WHERE bot=?")
          .all("test") as { text: string }[];
        assert.deepEqual(rows, []);
      } finally {
        checkDb.close();
      }

      // Lock was released by cancel().
      (
        await prepareSwitch({
          configFile: w.file,
          bot: "test",
          env: w.env,
          target: "claude",
          restart: async () => {},
        })
      ).cancel();

      // Also verify notify() ignores a closed store if shutdown closes it while apply() settles.
      const store2 = new Store(join(w.dataDir, "fio.sqlite"));
      const channel2 = new FakeChannel("telegram");
      let restartCalled = false;
      let relay2!: Relay;
      relay2 = new Relay({
        bot: config.bots[0]!,
        allBots: config.bots,
        channel: channel2,
        store: store2,
        env: w.env,
        log: { info: quiet, warn: quiet, error: quiet },
        harness: {
          configFile: w.file,
          restart: async () => {
            restartCalled = true;
            await relay2.stop();
            store2.close();
            throw new Error("Shutting down.");
          },
        },
      });
      await relay2.start();
      await channel2.push("/harness use claude", "42", "in-closed-store");
      await until(() => restartCalled, "second relay restart called");
      await until(
        () => readFileSync(w.file, "utf8") === w.yaml,
        "rollback restored config",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(rejections, []);
      // Lock was released after rollback + guarded notify().
      (
        await prepareSwitch({
          configFile: w.file,
          bot: "test",
          env: w.env,
          target: "claude",
          restart: async () => {},
        })
      ).cancel();
    } finally {
      process.off("unhandledRejection", onRejection);
      try {
        store.close();
      } catch {
        // Already closed by test.
      }
    }
  });
});

test("concurrent switches for two bots sharing one fio.yaml are serialized by config path", async () => {
  await withDir("fio-switch-two-lock-", async (dir) => {
    const w = world(dir);
    const work = listProfiles(w.dataDir, []).find((p) => p.name === "work")!;
    mkdirSync(join(dir, "work-alpha"));
    mkdirSync(join(dir, "work-beta"));
    writeFileSync(
      w.file,
      stringify({
        bots: [
          {
            name: "alpha",
            channel: {
              type: "telegram",
              token_env: "ALPHA_TOKEN",
              allowed_user_ids: [42],
            },
            agent: {
              command: work.agent.command,
              args: [...work.agent.args],
              env: { ...work.agent.env },
              cwd: join(dir, "work-alpha"),
            },
          },
          {
            name: "beta",
            channel: {
              type: "telegram",
              token_env: "BETA_TOKEN",
              allowed_user_ids: [42],
            },
            agent: {
              command: work.agent.command,
              args: [...work.agent.args],
              env: { ...work.agent.env },
              cwd: join(dir, "work-beta"),
            },
          },
        ],
      }),
    );

    let inRestart = false;
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    let publishedYaml = "";
    const alphaPending = await prepareSwitch({
      configFile: w.file,
      bot: "alpha",
      env: w.env,
      target: "claude",
      restart: async () => {
        publishedYaml = readFileSync(w.file, "utf8");
        inRestart = true;
        await restartGate;
        // fio.yaml must never be mutated by another bot while reload is draining.
        assert.equal(readFileSync(w.file, "utf8"), publishedYaml);
      },
    });

    const applyingAlpha = alphaPending.apply();
    await until(() => inRestart, "alpha entered restart");

    try {
      // Another bot targeting the same config file (even via a non-normalized path)
      // must be refused while alpha's switch is still applying.
      await assert.rejects(
        prepareSwitch({
          configFile: join(dir, ".", "fio.yaml"),
          bot: "beta",
          env: w.env,
          target: "pi",
          restart: async () => {
            throw new Error("Restart already running.");
          },
        }),
        (error) => {
          assert.ok(error instanceof HarnessSwitchError);
          assert.match(error.message, /already in progress/);
          return true;
        },
      );
      assert.equal(readFileSync(w.file, "utf8"), publishedYaml);
    } finally {
      releaseRestart();
    }

    assert.match(await applyingAlpha, /claude \(Claude Code\)/);
    const afterAlpha = parse(readFileSync(w.file, "utf8")).bots;
    assert.equal(afterAlpha[0].agent.env.FIO_PROFILE, PERSONAL);
    assert.equal(afterAlpha[1].agent.env.FIO_PROFILE, WORK);

    // After alpha finishes, beta can switch cleanly on the same config file.
    const betaPending = await prepareSwitch({
      configFile: w.file,
      bot: "beta",
      env: w.env,
      target: "pi",
      restart: async () => {},
    });
    assert.match(await betaPending.apply(), /pi \(Pi\)/);
    const afterBeta = parse(readFileSync(w.file, "utf8")).bots;
    assert.equal(afterBeta[0].agent.env.FIO_PROFILE, PERSONAL);
    assert.equal(afterBeta[1].agent.env.FIO_PROFILE, POCKET);
  });
});

test("hot harness switch via Telegram and CLI swaps one bot in place while sibling stays busy", async (t) => {
  await withDir("fio-hot-", async (dir) => {
    const w = world(dir);
    const work = listProfiles(w.dataDir, []).find((p) => p.name === "work")!;
    const [alphaCwd, betaCwd] = [
      join(dir, "work-alpha"),
      join(dir, "work-beta"),
    ];
    for (const cwd of [alphaCwd, betaCwd]) {
      mkdirSync(cwd);
      writeFileSync(join(cwd, "AGENTS.md"), "# persona\n");
    }
    // Local-only extract starts a real fio-web socket with zero network.
    saveWeb(w.dataDir, { search: [], extract: ["local"], keys: {} });
    const bot = (
      name: string,
      token_env: string,
      cwd: string,
      model: string,
      effort: string,
    ) => ({
      name,
      channel: { type: "telegram", token_env, allowed_user_ids: [42] },
      agent: {
        command: work.agent.command,
        args: [...work.agent.args],
        env: { ...work.agent.env },
        cwd,
        model,
        effort,
      },
    });
    writeFileSync(
      w.file,
      stringify({
        bots: [
          bot("alpha", "ALPHA_TOKEN", alphaCwd, "deep", "high"),
          bot("beta", "BETA_TOKEN", betaCwd, "tiny", "low"),
        ],
      }),
    );

    const prevEnv: Record<string, string | undefined> = {
      ALPHA_TOKEN: process.env.ALPHA_TOKEN,
      BETA_TOKEN: process.env.BETA_TOKEN,
      FIO_DATA_DIR: process.env.FIO_DATA_DIR,
    };
    process.env.ALPHA_TOKEN = ["111000", "alpha-test-token"].join(":");
    process.env.BETA_TOKEN = ["222000", "beta-test-token"].join(":");
    delete process.env.FIO_DATA_DIR;

    const handlers = new Map<string, (m: InboundMessage) => Promise<void>>();
    const sent = { alpha: [] as string[], beta: [] as string[] };
    const counts = { chStart: 0, chStop: 0, relayStart: 0, relayStop: 0 };
    let seq = 0;
    const botOf = (ch: TelegramChannel) =>
      (ch as unknown as { options: { botName: "alpha" | "beta" } }).options
        .botName;

    // Mock Telegram network only; fail closed on any raw Bot API call.
    t.mock.method(
      TelegramChannel.prototype as any,
      "call",
      async (m: unknown) => {
        throw new Error(`unexpected Telegram API call: ${String(m)}`);
      },
    );
    t.mock.method(
      TelegramChannel.prototype,
      "start",
      async function (
        this: TelegramChannel,
        onMessage: (m: InboundMessage) => Promise<void>,
      ) {
        counts.chStart++;
        handlers.set(botOf(this), onMessage);
      },
    );
    t.mock.method(
      TelegramChannel.prototype,
      "stop",
      async function (this: TelegramChannel) {
        counts.chStop++;
        handlers.delete(botOf(this));
      },
    );
    t.mock.method(
      TelegramChannel.prototype,
      "sendText",
      async function (this: TelegramChannel, _chat: string, text: string) {
        sent[botOf(this)].push(text);
        return { messageId: String(++seq) };
      },
    );
    t.mock.method(
      TelegramChannel.prototype,
      "showMenu",
      async function (
        this: TelegramChannel,
        _chat: string,
        text: string,
        _rows: unknown,
        id?: string,
      ) {
        sent[botOf(this)].push(text);
        return id ?? String(++seq);
      },
    );
    t.mock.method(TelegramChannel.prototype, "typing", async () => {});
    t.mock.method(TelegramChannel.prototype, "sendMedia", async () => ({}));
    const [origStart, origStop] = [Relay.prototype.start, Relay.prototype.stop];
    t.mock.method(Relay.prototype, "start", async function (this: Relay) {
      counts.relayStart++;
      return origStart.call(this);
    });
    t.mock.method(Relay.prototype, "stop", async function (this: Relay) {
      counts.relayStop++;
      return origStop.call(this);
    });

    const push = async (name: "alpha" | "beta", text: string) => {
      const onMessage = handlers.get(name);
      if (!onMessage) throw new Error(`channel not started for ${name}`);
      await onMessage({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: `in-${++seq}`,
        text,
      });
    };
    const send = async (
      name: "alpha" | "beta",
      text: string,
      match: RegExp,
    ) => {
      const from = sent[name].length;
      await push(name, text);
      await until(
        () => sent[name].slice(from).some((s) => match.test(s)),
        `${name} ${match}`,
      );
    };
    const promptOf = (preset: string, needle: string) =>
      w
        .log(preset)
        .find(
          (l) =>
            l.method === "session/prompt" &&
            JSON.stringify(l.params.prompt).includes(needle),
        );
    const promptBody = (line: LogLine | undefined) => {
      assert.ok(line, "expected outgoing session/prompt");
      const blocks = (line.params.prompt ?? []) as Array<{
        type: string;
        text?: string;
      }>;
      const text = blocks.find(
        (b) => b.type === "text" && !b.text?.startsWith("[fio send_file turn:"),
      )?.text;
      assert.ok(text, "expected outgoing prompt text block");
      return text;
    };
    const expectPrompt = (
      line: LogLine | undefined,
      name: string,
      body: string,
      carried?: { has: string[]; not: string[] },
    ) => {
      const { history, rest: text } = splitHistory(promptBody(line));
      // Only the first prompt after a switch carries recent history.
      assert.equal(!!history, !!carried, history);
      for (const item of carried?.has ?? []) assert.ok(history.includes(item));
      for (const item of carried?.not ?? [])
        assert.ok(!history.includes(item), item);
      const lines = text.split("\n");
      assert.equal(lines.length, 4, text);
      assert.match(
        lines[0]!,
        /^\[fio · telegram · \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^\]]+\]$/,
      );
      assert.equal(
        lines[1],
        `Your bot name is ${JSON.stringify(name)}, not the underlying agent or model. Keep your configured persona and role.`,
      );
      assert.equal(lines[2], REACTION_INSTRUCTION);
      assert.equal(lines[3], body);
      assert.doesNotMatch(text, /# persona/);
      return text;
    };
    const webSockOf = (
      preset: string,
      method: "session/new" | "session/load",
      cwd: string,
      sessionId?: string,
    ) =>
      w
        .log(preset)
        .filter(
          (l) =>
            l.method === method &&
            l.params.cwd === cwd &&
            (sessionId === undefined || l.params.sessionId === sessionId) &&
            l.params.mcpServers.some((s: any) => s.name === "fio-web"),
        )
        .at(-1)
        ?.params.mcpServers.find((s: any) => s.name === "fio-web")
        ?.args.at(-1) as string | undefined;
    const cli = (args: string[]) =>
      new Promise<{ status: number; stdout: string; stderr: string }>(
        (resolve, reject) =>
          execFile(
            process.execPath,
            [
              "--import",
              TSX,
              "src/main.ts",
              "setup",
              "harness",
              "--config",
              w.file,
              "--bot",
              "alpha",
              ...args,
            ],
            {
              env: { PATH: process.env.PATH, HOME: dir },
              encoding: "utf8",
              timeout: 12_000,
            },
            (err, stdout, stderr) =>
              err?.killed
                ? reject(new Error(`CLI timed out: ${stderr || stdout}`))
                : resolve({
                    status: err
                      ? typeof err.code === "number"
                        ? err.code
                        : 1
                      : 0,
                    stdout,
                    stderr,
                  }),
          ),
      );

    const prevSigint = new Set<Function>(process.listeners("SIGINT"));
    const prevSigterm = new Set<Function>(process.listeners("SIGTERM"));
    let sigint: NodeJS.SignalsListener | undefined;
    try {
      const config = parseConfig(readFileSync(w.file, "utf8"), {
        baseDir: dir,
        env: process.env,
        configFile: w.file,
      });
      await runMain(config, config.bots, w.file);
      sigint = process.listeners("SIGINT").find((fn) => !prevSigint.has(fn)) as
        NodeJS.SignalsListener | undefined;
      const sigterm = process
        .listeners("SIGTERM")
        .find((fn) => !prevSigterm.has(fn)) as
        NodeJS.SignalsListener | undefined;
      if (sigint) process.off("SIGINT", sigint);
      if (sigterm) process.off("SIGTERM", sigterm);
      assert.ok(existsSync(join(w.dataDir, ".restart", "run.sock")));

      // Warm up both bots on the same chat (42) on Codex.
      await send("alpha", "alpha codex 1", /reply 1 to: alpha codex 1/);
      await send("beta", "beta codex 1", /reply 1 to: beta codex 1/);
      const alphaCodex1 = promptOf("codex", "alpha codex 1")!;
      const alphaCodexId = alphaCodex1.params.sessionId as string;
      const beta1 = promptOf("codex", "beta codex 1")!;
      const betaId = beta1.params.sessionId as string;
      expectPrompt(alphaCodex1, "alpha", "alpha codex 1");
      expectPrompt(beta1, "beta", "beta codex 1");
      const webSock = webSockOf("codex", "session/new", alphaCwd)!;
      assert.ok(alphaCodexId && betaId && webSock && existsSync(webSock));
      const webIno = statSync(webSock).ino;

      // Keep sibling busy waiting for permission through both Telegram and CLI paths.
      await send("beta", "PERMISSION", /asks for permission/);
      const betaBusyMark = sent.beta.length;

      // 1) Telegram /harness use: Codex -> Claude.
      await send(
        "alpha",
        "/harness use claude",
        /Harness switched to personal\./,
      );
      await send("alpha", "alpha claude 1", /reply 1 to: alpha claude 1/);
      const claude1 = promptOf("claude", "alpha claude 1")!;
      expectPrompt(claude1, "alpha", "alpha claude 1", {
        has: ["alpha codex 1", "reply 1 to: alpha codex 1"],
        not: ["beta"],
      });
      assert.equal(webSockOf("claude", "session/new", alphaCwd), webSock);

      // Failed switch leaves YAML and live Claude session/pid unchanged.
      rmSync(join(w.home("work"), "auth"));
      await send(
        "alpha",
        "/harness use codex",
        /Authentication required.*fio login work/,
      );
      assert.equal(
        parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
        PERSONAL,
      );
      await send("alpha", "alpha claude 2", /reply 2 to: alpha claude 2/);
      const claude2 = promptOf("claude", "alpha claude 2")!;
      expectPrompt(claude2, "alpha", "alpha claude 2");
      assert.equal(claude2.params.sessionId, claude1.params.sessionId);
      assert.equal(claude2.pid, claude1.pid);
      writeFileSync(join(w.home("work"), "auth"), "synthetic");

      // 2) CLI switch back: Claude -> Codex while sibling is still waiting.
      const back = await cli(["--use", "codex"]);
      assert.equal(back.status, 0, back.stderr);
      assert.match(back.stdout, /Harness switched to codex \(Codex\)/);
      assert.doesNotMatch(back.stdout, /Start Fio to apply/);
      const bots = parse(readFileSync(w.file, "utf8")).bots;
      assert.deepEqual(
        [
          bots[0].agent.env.FIO_PROFILE,
          bots[0].agent.model,
          bots[0].agent.effort,
          bots[1].agent.env.FIO_PROFILE,
        ],
        [WORK, "deep", "high", WORK],
      );
      await send("alpha", "alpha codex 2", /reply 2 to: alpha codex 2/);
      const alphaCodex2 = promptOf("codex", "alpha codex 2")!;
      assert.equal(alphaCodex2.params.sessionId, alphaCodexId);
      // Codex already saw its own turn; it receives only Claude's.
      expectPrompt(alphaCodex2, "alpha", "alpha codex 2", {
        has: ["alpha claude 1", "alpha claude 2", "reply 2 to: alpha claude 2"],
        not: ["alpha codex 1", "beta"],
      });
      assert.equal(
        webSockOf("codex", "session/load", alphaCwd, alphaCodexId),
        webSock,
      );

      // Sibling stayed live without cancel and completes its pending permission.
      assert.ok(
        !sent.beta
          .slice(betaBusyMark)
          .some((s) => /permission: selected|cancelled|Stopped/i.test(s)),
      );
      assert.ok(
        !w
          .log("codex")
          .some(
            (l) =>
              l.method === "session/cancel" && l.params.sessionId === betaId,
          ),
      );
      await send("beta", "1", /permission: selected allow/);
      const betaPrompts = w
        .log("codex")
        .filter(
          (l) => l.method === "session/prompt" && l.params.sessionId === betaId,
        );
      assert.equal(betaPrompts.length, 2);
      expectPrompt(betaPrompts[1], "beta", "PERMISSION");
      assert.ok(betaPrompts.every((l) => l.pid === beta1.pid));

      // No bot/channel/web restart and no prompt or history replay.
      assert.deepEqual(counts, {
        chStart: 2,
        chStop: 0,
        relayStart: 2,
        relayStop: 0,
      });
      assert.ok(existsSync(webSock) && statSync(webSock).ino === webIno);
      const promptLines = [...w.log("codex"), ...w.log("claude")].filter(
        (l) => l.method === "session/prompt",
      );
      assert.doesNotMatch(
        promptLines.map((l) => JSON.stringify(l.params.prompt)).join("\n"),
        /\/harness/,
      );
      // Each message is sent once to be answered; history blocks are checked above.
      const allPrompts = promptLines.map(promptBodyText).join("\n");
      for (const msg of [
        "alpha codex 1",
        "alpha claude 1",
        "alpha claude 2",
        "alpha codex 2",
        "beta codex 1",
        "PERMISSION",
      ])
        assert.equal(allPrompts.split(msg).length - 1, 1);
      assert.ok(
        ![...sent.alpha, ...sent.beta].some((s) =>
          s.includes("REPLAYED HISTORY"),
        ),
      );
    } finally {
      if (sigint) {
        if (handlers.has("beta"))
          await push("beta", "/stop").catch(() => undefined);
        let done!: () => void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exited = new Promise<void>((r) => (done = r));
        const exitMock = t.mock.method(process, "exit", (() =>
          done()) as unknown as typeof process.exit);
        try {
          sigint("SIGINT");
          await Promise.race([
            exited,
            new Promise<void>((r) => (timer = setTimeout(r, 10_000))),
          ]);
        } finally {
          clearTimeout(timer);
          exitMock.mock.restore();
        }
      }
      for (const [k, v] of Object.entries(prevEnv))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });
});

interface CapturedMenu {
  chatId: string;
  text: string;
  rows: InlineKeyboard;
  messageId?: string;
  id: string;
}

async function pickerRelay(
  dir: string,
  profiles: Array<{
    name: string;
    preset: "claude" | "opencode" | "codex";
    id: string;
  }>,
  currentName: string,
  hot = false,
) {
  const dataDir = join(dir, "data");
  mkdirSync(join(dir, "work"));
  writeFileSync(join(dir, "auth"), "synthetic");
  for (const preset of new Set([
    "claude",
    "opencode",
    ...profiles.map((p) => p.preset),
  ] as const)) {
    const h = installedHarness(dataDir, preset);
    mkdirSync(h.binDir, { recursive: true });
    writeFileSync(
      h.agent.command,
      [
        "#!/bin/sh",
        '[ -f "$HOME/auth" ] || export FAKE_AUTH_REQUIRED=1',
        "export FAKE_OPTIONS=full",
        ...(hot
          ? [
              `[ ! -f ${join(dir, preset + ".offline")} ] || exit 77`,
              `export FAKE_ANSWER_FILE=${join(dir, "answer")}`,
            ]
          : []),
        `export FAKE_AGENT_LOG=${join(dir, preset + ".jsonl")}`,
        `export FAKE_AGENT_STATE=${join(dir, "state-" + preset)}`,
        `exec ${process.execPath} --import ${TSX} ${FAKE_AGENT}`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    if (preset === "codex")
      writeFileSync(join(h.binDir, preset), "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
      });
    if (preset === "claude") {
      writeFileSync(
        join(h.binDir, "claude"),
        [
          "#!/bin/sh",
          "if [ -f \"$HOME/auth\" ]; then printf '%s\\n' '{\"loggedIn\":true}'; exit 0; fi",
          "printf '%s\\n' '{\"loggedIn\":false}'",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
    }
  }
  mkdirSync(join(dataDir, "profiles"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dataDir, "profiles", "index.json"),
    JSON.stringify(profiles),
  );
  for (const p of profiles) {
    mkdirSync(join(dataDir, "profiles", p.id), { mode: 0o700 });
    writeFileSync(join(dataDir, "profiles", p.id, "auth"), "synthetic");
  }
  const current = listProfiles(dataDir, []).find(
    (p) => p.name === currentName,
  )!;
  const file = join(dir, "fio.yaml");
  const yaml = stringify({
    bots: [
      {
        name: "coder",
        channel: {
          type: "telegram",
          token_env: "BOT_TOKEN",
          allowed_user_ids: [42],
        },
        agent: {
          command: current.agent.command,
          args: current.agent.args,
          env: current.agent.env,
          cwd: join(dir, "work"),
        },
      },
    ],
  });
  writeFileSync(file, yaml);
  const env = { PATH: process.env.PATH, HOME: dir };
  const config = parseConfig(yaml, { baseDir: dir, env, configFile: file });
  const store = new Store(join(dataDir, "fio.sqlite"));
  const channel: FakeChannel & Channel = Object.assign(
    new FakeChannel("telegram"),
    { telegramBotId: "bot-42" },
  );
  const menus: CapturedMenu[] = [];
  let seq = 0;
  channel.showMenu = async function (chatId, text, rows, messageId) {
    assert.equal(this, channel);
    const id = messageId ?? `menu-${++seq}`;
    menus.push({ chatId, text, rows, messageId, id });
    return id;
  };
  const clock = { now: Date.UTC(2026, 11, 12, 20, 15, 0) };
  let restarts = 0;
  const quiet = () => {};
  const relay = new Relay({
    bot: config.bots[0],
    allBots: config.bots,
    channel,
    store,
    env,
    now: () => clock.now,
    log: { info: quiet, warn: quiet, error: quiet },
    harness: {
      configFile: file,
      restart: async (request) => {
        if (hot)
          await relay.switchHarness(
            parseConfig(readFileSync(file, "utf8"), {
              baseDir: dir,
              env,
              configFile: file,
            }).bots[0].agent,
            undefined,
            request,
          );
        restarts++;
      },
    },
  });
  await relay.start();
  const log = (preset: string): LogLine[] => {
    const path = join(dir, preset + ".jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogLine);
  };
  const click = (
    menuId: string,
    callbackData: string,
    overrides: Partial<InboundMessage> = {},
  ) =>
    relay.receive({
      channel: "telegram",
      chatId: "42",
      senderId: "42",
      messageId: menuId,
      text: "",
      callbackData,
      telegramCallbackBotId: channel.telegramBotId,
      ...overrides,
    });
  const noPrompts = () => {
    for (const preset of ["claude", "opencode"])
      assert.ok(!log(preset).some((l) => l.method === "session/prompt"));
  };
  return {
    file,
    yaml,
    relay,
    channel,
    menus,
    clock,
    restarts: () => restarts,
    click,
    noPrompts,
    store,
    log,
    async close() {
      await relay.stop();
      store.close();
    },
  };
}

test("Telegram harness picker renders exact title, vertical buttons, and requires Switch with context before switching", async () => {
  await withDir("fio-picker-confirm-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [
        { name: "personal", preset: "claude", id: PERSONAL },
        { name: "main", preset: "opencode", id: WORK },
      ],
      "main",
    );
    try {
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 1, "picker opened");
      const first = r.menus[0]!;
      assert.equal(first.text, "Harness · coder");
      assert.deepEqual(
        first.rows.map((row) => row.map((b) => b.text)),
        [["Claude Code"], ["✓ main"], ["personal"], ["Close"]],
      );

      // Selecting a target requires Switch with context before switching.
      await r.click(first.id, first.rows[2]![0]!.callback_data);
      await until(() => r.menus.length === 2, "confirm step shown");
      assert.equal(r.restarts(), 0);
      assert.equal(readFileSync(r.file, "utf8"), r.yaml);
      const confirmMenu = r.menus[1]!;
      assert.equal(confirmMenu.messageId, first.id);
      const confirmBtn = confirmMenu.rows
        .flat()
        .find((b) => b.text === "Switch with context");
      assert.ok(confirmBtn, "Switch with context button present");

      await r.click(first.id, confirmBtn.callback_data);
      await until(() => r.restarts() === 1, "confirmed switch applied");
      assert.equal(
        parse(readFileSync(r.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
        PERSONAL,
      );

      // Replaying the confirmed callback is rejected.
      await r.click(first.id, confirmBtn.callback_data);
      await r.relay.idle();
      assert.equal(r.restarts(), 1);
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});

test("Telegram model picker opens the new harness's model options after a confirmed switch", async () => {
  await withDir("fio-model-harness-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [
        { name: "personal", preset: "claude", id: PERSONAL },
        { name: "main", preset: "opencode", id: WORK },
      ],
      "main",
      true,
    );
    try {
      await r.channel.push("/model", "42");
      await until(() => r.menus.length === 1, "harness step shown");
      const first = r.menus[0]!;
      assert.match(first.text, /Choose a harness/);
      assert.equal(r.relay.liveAgents(), 0);
      const personal = first.rows
        .flat()
        .find((button) => button.text === "personal")!;
      await r.click(first.id, personal.callback_data);
      await until(() => r.menus.length === 2, "confirmation shown");
      const confirm = r.menus[1]!.rows.flat().find(
        (button) => button.text === "Switch with context",
      )!;
      assert.equal(r.restarts(), 0);
      await r.click(first.id, confirm.callback_data);
      await until(
        () => r.menus.some((menu) => /Choose model/.test(menu.text)),
        "new harness's model step shown",
      );
      const models = r.menus.at(-1)!;
      assert.equal(models.messageId, first.id);
      assert.ok(models.rows.flat().some(({ text }) => text === "← Harness"));
      assert.equal(r.restarts(), 1);
      assert.ok(
        r.log("claude").some((entry) => entry.method === "session/new"),
      );
      assert.ok(
        !r.log("opencode").some((entry) => entry.method === "session/new"),
      );
      const deep = models.rows.flat().find((button) => button.text === "deep")!;
      await r.click(first.id, deep.callback_data);
      await r.relay.idle();
      assert.equal(r.store.preferences("coder", "42").model, "deep");
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});

test("Telegram harness picker handles Close, expiry, wrong message/user, and group rejection", async () => {
  await withDir("fio-picker-guards-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [
        { name: "personal", preset: "claude", id: PERSONAL },
        { name: "main", preset: "opencode", id: WORK },
      ],
      "main",
    );
    try {
      // Group chat bare /harness is refused without opening a menu.
      await r.relay.receive({
        channel: "telegram",
        chatId: "-100",
        senderId: "42",
        messageId: "g1",
        text: "/harness",
      });
      await r.channel.waitFor(/authorized users in a private Telegram chat/);
      assert.equal(r.menus.length, 0);

      // Close clears the keyboard and invalidates further callbacks.
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 1, "first menu");
      const m1 = r.menus[0]!;
      const closeBtn = m1.rows.flat().find((b) => b.text === "Close")!;
      const claudeBtn1 = m1.rows[0]![0]!;
      await r.click(m1.id, closeBtn.callback_data);
      await until(() => r.menus.length === 2, "menu closed");
      assert.equal(r.menus[1]!.messageId, m1.id);
      assert.deepEqual(r.menus[1]!.rows, []);
      await r.click(m1.id, claudeBtn1.callback_data);
      await r.relay.idle();
      assert.equal(r.menus.length, 2);

      // Wrong messageId, wrong author, wrong user, group callback, and expired menu are rejected.
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 3, "second menu");
      const m2 = r.menus[2]!;
      const claudeBtn2 = m2.rows[0]![0]!;
      await r.click("wrong-message-id", claudeBtn2.callback_data);
      await r.click(m2.id, claudeBtn2.callback_data, {
        telegramCallbackBotId: "other-bot",
      });
      await r.click(m2.id, claudeBtn2.callback_data, { senderId: "99" });
      await r.click(m2.id, claudeBtn2.callback_data, { chatId: "-100" });
      r.clock.now += 16 * 60_000;
      await r.click(m2.id, claudeBtn2.callback_data);
      await r.relay.idle();
      assert.equal(r.menus.length, 3);
      assert.equal(r.restarts(), 0);
      assert.equal(readFileSync(r.file, "utf8"), r.yaml);
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});

test("Telegram harness picker shows tags, keeps default selection explicit, and preserves textual commands", async () => {
  await withDir("fio-picker-multi-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [
        { name: "work", preset: "claude", id: WORK },
        { name: "personal", preset: "claude", id: PERSONAL },
        { name: "main", preset: "opencode", id: POCKET },
      ],
      "main",
    );
    try {
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 1, "multi-account menu");
      const labels = r.menus[0]!.rows.map((row) => row.map((b) => b.text));
      assert.equal(r.menus[0]!.text, "Harness · coder");
      assert.ok(labels.every((row) => row.length === 1));
      const flat = labels.flat();
      assert.ok(flat.includes("work"));
      assert.ok(flat.includes("personal"));
      assert.ok(flat.includes("Claude Code"));
      assert.ok(flat.includes("✓ main"));
      assert.ok(!flat.some((l) => /legacy/i.test(l)));
      assert.equal(flat.at(-1), "Close");

      // Existing explicit textual commands remain preserved, including explicit real legacy.
      await r.channel.push("/harness current", "42");
      await r.channel.waitFor(/OpenCode/);
      await r.channel.push("/harness list", "42");
      await r.channel.waitFor(/\/harness use <harness>/);
      await r.channel.push("/harness use claude legacy", "42");
      await until(() => r.restarts() === 1, "explicit legacy switch");
      const after = parse(readFileSync(r.file, "utf8")).bots[0];
      assert.match(after.agent.command, /harnesses\/claude\//);
      assert.equal(after.agent.env.FIO_PROFILE, undefined);
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});

test("Telegram /harness uses literal profileName, untagged Codex, disambiguates collisions, and /status hides UUID before session", async () => {
  await withDir("fio-picker-literal-", async (dir) => {
    const w = world(dir);
    // Replace index with a sole named Claude profile "claude-work" and switch bot to untagged default Codex.
    const indexPath = join(w.dataDir, "profiles", "index.json");
    rmSync(indexPath, { force: true });
    writeFileSync(
      indexPath,
      JSON.stringify([{ name: "claude-work", preset: "claude", id: PERSONAL }]),
      { mode: 0o600 },
    );
    const codexDefault = installedHarness(w.dataDir, "codex");
    const parsed = parse(readFileSync(w.file, "utf8"));
    parsed.bots[0].agent = {
      ...parsed.bots[0].agent,
      command: codexDefault.agent.command,
      args: codexDefault.agent.args,
      env: codexDefault.agent.env,
    };
    const yaml = stringify(parsed);
    writeFileSync(w.file, yaml);

    const env = { PATH: process.env.PATH, HOME: dir };
    const config = parseConfig(yaml, { baseDir: dir, env, configFile: w.file });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel: FakeChannel & Channel = Object.assign(
      new FakeChannel("telegram"),
      { telegramBotId: "bot-42" },
    );
    const menus: CapturedMenu[] = [];
    let seq = 0;
    channel.showMenu = async (chatId, text, rows, messageId) => {
      const id = messageId ?? `menu-${++seq}`;
      menus.push({ chatId, text, rows, messageId, id });
      return id;
    };
    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      harness: {
        configFile: w.file,
        restart: async () => {
          const next = parseConfig(readFileSync(w.file, "utf8"), {
            baseDir: dir,
            env,
            configFile: w.file,
          });
          await relay.switchHarness(next.bots[0].agent);
        },
      },
    });
    await relay.start();
    await relay.idle();
    try {
      // /status before any session on untagged Codex: shows Codex, no legacy wording, no UUID.
      await channel.push("/status", "42");
      const statusBefore = (await channel.waitFor(/Bot: test/)).text;
      assert.match(statusBefore, /Harness: Codex \(stopped\)/);
      assert.doesNotMatch(statusBefore, /legacy|unknown until it starts/i);
      assert.doesNotMatch(
        statusBefore,
        /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i,
      );

      // /harness shows literal "claude-work" even as sole Claude profile, and "✓ Codex" with no legacy wording.
      await channel.push("/harness", "42");
      await until(() => menus.length === 1, "picker opened");
      assert.equal(menus[0]!.text, "Harness · test");
      assert.deepEqual(
        menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["claude-work"], ["✓ Codex"], ["Close"]],
      );

      // Pick claude-work -> exact confirmation text -> Confirm -> exact result text -> /status before session.
      const claudeBtn = menus[0]!.rows[0]![0]!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: claudeBtn.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 2, "confirm opened");
      assert.equal(menus[1]!.text, "Harness · test\nSwitch to claude-work?");
      const confirmBtn = menus[1]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: confirmBtn.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      const switched = (await channel.waitFor(/Harness switched to/)).text;
      assert.match(switched, /^Harness switched to claude-work\./);
      assert.doesNotMatch(switched, /legacy/i);

      // /status before any session on claude-work: shows claude-work, no UUID, no legacy wording.
      await channel.push("/status", "42");
      const statusAfter = (await channel.waitFor(/Harness: claude-work/)).text;
      assert.match(statusAfter, /Harness: claude-work \(stopped\)/);
      assert.match(statusAfter, /Profile: claude-work/);
      assert.doesNotMatch(statusAfter, new RegExp(PERSONAL, "i"));
      assert.doesNotMatch(statusAfter, /legacy|unknown until it starts/i);

      // Collision disambiguation: named profile literally named "Codex" alongside bound untagged Codex.
      writeFileSync(
        join(w.dataDir, "profiles", "index.json"),
        JSON.stringify([
          { name: "Codex", preset: "codex", id: WORK },
          { name: "claude-work", preset: "claude", id: PERSONAL },
        ]),
      );
      // Bind a second bot in fio.yaml to untagged Codex so both "Codex" (named) and untagged Codex appear.
      const withCollision = parse(readFileSync(w.file, "utf8"));
      withCollision.bots.push({
        ...withCollision.bots[0],
        name: "other",
        channel: {
          type: "telegram",
          token_env: "OTHER_BOT_TOKEN",
          allowed_user_ids: [42],
        },
        agent: {
          ...withCollision.bots[0].agent,
          cwd: join(dir, "work-other"),
          command: codexDefault.agent.command,
          args: codexDefault.agent.args,
          env: codexDefault.agent.env,
        },
      });
      writeFileSync(w.file, stringify(withCollision));
      await channel.push("/harness", "42");
      await until(() => menus.length === 4, "collision picker opened");
      const collisionLabels = menus[3]!.rows.flat().map((b) => b.text);
      const codexLabels = collisionLabels.filter((l) => /Codex/.test(l));
      assert.equal(codexLabels.length, 2);
      assert.equal(new Set(codexLabels.map((l) => l.toLowerCase())).size, 2);
      assert.ok(!collisionLabels.some((l) => /legacy/i.test(l)));
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("Telegram /harness A→B→A with two named Claude profiles suppresses stale last-turn metrics after switch", async () => {
  await withDir("fio-picker-aba-", async (dir) => {
    const w = world(dir);
    writeFileSync(
      join(w.dataDir, "profiles", "index.json"),
      JSON.stringify([
        { name: "claude-work", preset: "claude", id: WORK },
        { name: "claude-personal", preset: "claude", id: PERSONAL },
      ]),
    );
    const workProfile = listProfiles(w.dataDir, []).find(
      (p) => p.name === "claude-work",
    )!;
    const parsed = parse(readFileSync(w.file, "utf8"));
    parsed.bots[0].agent = {
      ...parsed.bots[0].agent,
      command: workProfile.agent.command,
      args: workProfile.agent.args,
      env: workProfile.agent.env,
    };
    const yaml = stringify(parsed);
    writeFileSync(w.file, yaml);

    const env = { PATH: process.env.PATH, HOME: dir };
    const config = parseConfig(yaml, { baseDir: dir, env, configFile: w.file });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel: FakeChannel & Channel = Object.assign(
      new FakeChannel("telegram"),
      { telegramBotId: "bot-42" },
    );
    const menus: CapturedMenu[] = [];
    let seq = 0;
    channel.showMenu = async (chatId, text, rows, messageId) => {
      const id = messageId ?? `menu-${++seq}`;
      menus.push({ chatId, text, rows, messageId, id });
      return id;
    };
    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      harness: {
        configFile: w.file,
        restart: async () => {
          const next = parseConfig(readFileSync(w.file, "utf8"), {
            baseDir: dir,
            env,
            configFile: w.file,
          });
          await relay.switchHarness(next.bots[0].agent);
        },
      },
    });
    await relay.start();
    try {
      // Run one turn on A (claude-work).
      await channel.push("hello from A", "42");
      await channel.waitFor(/reply 1 to: hello from A/);

      await channel.push("/status", "42");
      const statusA1 = (await channel.waitFor(/Last prompt:/)).text;
      assert.match(statusA1, /Harness: claude-work/);
      assert.match(statusA1, /Profile: claude-work/);
      assert.match(statusA1, /Last prompt:/);
      assert.doesNotMatch(statusA1, new RegExp(WORK, "i"));

      // Switch A -> B (claude-personal) via Telegram picker.
      await channel.push("/harness", "42");
      await until(() => menus.length === 1, "picker A->B");
      assert.deepEqual(
        menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["claude-personal"], ["✓ claude-work"], ["Close"]],
      );
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: menus[0]!.rows[0]![0]!.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 2, "confirm A->B");
      assert.equal(
        menus[1]!.text,
        "Harness · test\nSwitch to claude-personal?",
      );
      const confirmB = menus[1]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: confirmB.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      const switchedB = (
        await channel.waitFor(/Harness switched to claude-personal\./)
      ).text;
      assert.match(switchedB, /^Harness switched to claude-personal\./);

      // /status on B before any session: suppresses last-turn metrics from A!
      await channel.push("/status", "42");
      const statusB = (await channel.waitFor(/Harness: claude-personal/)).text;
      assert.match(statusB, /Session: none yet/);
      assert.doesNotMatch(statusB, /Last prompt:|Tokens:/);
      assert.doesNotMatch(statusB, new RegExp(PERSONAL, "i"));

      // Switch B -> A (claude-work) via Telegram picker.
      await channel.push("/harness", "42");
      await until(() => menus.length === 4, "picker B->A");
      assert.deepEqual(
        menus[3]!.rows.map((row) => row.map((b) => b.text)),
        [["✓ claude-personal"], ["claude-work"], ["Close"]],
      );
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[3]!.id,
        text: "",
        callbackData: menus[3]!.rows[1]![0]!.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 5, "confirm B->A");
      assert.equal(menus[4]!.text, "Harness · test\nSwitch to claude-work?");
      const confirmA = menus[4]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[3]!.id,
        text: "",
        callbackData: confirmA.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await channel.waitFor(/Harness switched to claude-work\./);

      // /status back on A restores A's session and last-turn metrics.
      await channel.push("/status", "42");
      const statusA2 = (await channel.waitFor(/Turns in session: 1/)).text;
      assert.match(statusA2, /Harness: claude-work/);
      assert.match(statusA2, /Last prompt:/);
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("Telegram /harness only offers unbound default Claude when auth is verified, never merely installed", async () => {
  await withDir("fio-picker-default-claude-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [{ name: "claude-work", preset: "claude", id: WORK }],
      "claude-work",
    );
    try {
      // Without $HOME/auth, unbound default Claude is merely installed -> NOT offered.
      rmSync(join(dir, "auth"), { force: true });
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 1, "unauth default hidden");
      assert.deepEqual(
        r.menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["✓ claude-work"], ["Close"]],
      );

      // With $HOME/auth (reliable existing auth evidence via claude auth status --json), it IS offered as "Claude Code".
      writeFileSync(join(dir, "auth"), "synthetic");
      await r.channel.push("/harness", "42");
      await until(() => r.menus.length === 2, "auth default offered");
      assert.deepEqual(
        r.menus[1]!.rows.map((row) => row.map((b) => b.text)),
        [["Claude Code"], ["✓ claude-work"], ["Close"]],
      );
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});

test("CLI Rename tag for in-use default Codex supports rollback, collision check, save/reopen, session preservation, and Telegram presentation", async () => {
  await withDir("fio-rename-default-", async (dir) => {
    const w = world(dir);
    writeFileSync(join(dir, "auth"), "synthetic");
    const indexPath = join(w.dataDir, "profiles", "index.json");
    rmSync(indexPath, { force: true });
    writeFileSync(
      indexPath,
      JSON.stringify([{ name: "claude-work", preset: "claude", id: PERSONAL }]),
      { mode: 0o600 },
    );
    const codexDefault = installedHarness(w.dataDir, "codex");
    const parsed = parse(readFileSync(w.file, "utf8"));
    parsed.bots[0].agent = {
      ...parsed.bots[0].agent,
      command: codexDefault.agent.command,
      args: codexDefault.agent.args,
      env: codexDefault.agent.env,
    };
    const yaml = stringify(parsed);
    writeFileSync(w.file, yaml);
    const env = { PATH: process.env.PATH, HOME: dir };
    const status = () =>
      inspectConfig(readFileSync(w.file, "utf8"), {
        baseDir: dir,
        env,
        configFile: w.file,
      });
    const fakeIo = (answers: string[]) => {
      let i = 0;
      return {
        ask: async () => answers[i++] ?? "b",
        secret: async () => "",
        close: () => {},
      };
    };

    // Start relay and run a turn on untagged default Codex to create a session.
    const config = parseConfig(yaml, { baseDir: dir, env, configFile: w.file });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel: FakeChannel & Channel = Object.assign(
      new FakeChannel("telegram"),
      { telegramBotId: "bot-42" },
    );
    const menus: CapturedMenu[] = [];
    let seq = 0;
    channel.showMenu = async (chatId, text, rows, messageId) => {
      const id = messageId ?? `menu-${++seq}`;
      menus.push({ chatId, text, rows, messageId, id });
      return id;
    };
    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      harness: { configFile: w.file, restart: async () => {} },
    });
    await relay.start();
    try {
      await channel.push("hello codex", "42");
      await channel.waitFor(/reply 1 to: hello codex/);
      const sessionBefore = store.activeSession("test", "42")?.session_id;
      assert.ok(sessionBefore);

      // 1. Rollback with b: draft rename is discarded, index.json and fio.yaml unchanged.
      const beforeIndex = readFileSync(
        join(w.dataDir, "profiles", "index.json"),
        "utf8",
      );
      await profileMenu(fakeIo(["3", "2", "codex-temp", "b"]), status());
      assert.equal(
        readFileSync(join(w.dataDir, "profiles", "index.json"), "utf8"),
        beforeIndex,
      );

      // 2. Collision with existing named profile "claude-work" is rejected; valid tag "codex-main" saves.
      const state = status();
      const draft = harnessDraft(state);
      assert.equal(
        await profileMenu(
          fakeIo(["3", "2", "CLAUDE-WORK", "codex-main", "s"]),
          state,
          draft,
        ),
        "save",
      );
      draft.commit();
      const savedIndex = JSON.parse(
        readFileSync(join(w.dataDir, "profiles", "index.json"), "utf8"),
      );
      assert.deepEqual(savedIndex, [
        { name: "claude-work", preset: "claude", id: PERSONAL },
        { name: "codex-main", preset: "codex", default: true },
      ]);
      // fio.yaml binding, env, HOME, credentials untouched.
      assert.equal(readFileSync(w.file, "utf8"), yaml);

      // 3. Reopen preserves saved alias and existing session is untouched.
      await profileMenu(fakeIo(["b"]), status());
      assert.equal(
        store.activeSession("test", "42")?.session_id,
        sessionBefore,
      );

      // 4. Telegram /harness and /status present the renamed tag without legacy wording or UUID.
      await channel.push("/harness", "42");
      await until(() => menus.length === 1, "renamed codex picker");
      assert.deepEqual(
        menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["Claude Code"], ["claude-work"], ["✓ codex-main"], ["Close"]],
      );
      await channel.push("/status", "42");
      const statusText = (await channel.waitFor(/Harness: codex-main/)).text;
      assert.match(statusText, /Harness: codex-main \(running\)/);
      assert.match(statusText, /Profile: codex-main/);
      assert.match(statusText, /Turns in session: 1/);
      assert.doesNotMatch(statusText, /legacy/i);
      // Native session IDs may themselves be UUIDs. Never expose them, or
      // attribute a turn to a session ID reused by a different account.
      store.startSession("test", "42", WORK, Date.now());
      store.recordTurn({
        bot: "test",
        chatId: "42",
        sessionId: WORK,
        kind: "turn",
        startedAt: Date.now(),
        durationMs: 1,
        promptChars: 2,
        replyChars: 3,
        inputTokens: 901,
      });
      await channel.push("/status", "42");
      const active = (await channel.waitFor(/901 in/)).text;
      assert.doesNotMatch(active, new RegExp(`${WORK}|legacy`, "i"));
      store.bindHarness("test", "default:claude");
      store.startSession("test", "42", WORK, Date.now());
      assert.equal(store.lastTurn("test", "42", WORK), undefined);
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("Telegram /harness supports authenticated unbound default Claude with dotted saved alias alongside claude-work, round-trips, and keeps CLI unchanged", async () => {
  await withDir("fio-picker-claude-alias-", async (dir) => {
    const w = world(dir);
    writeFileSync(join(dir, "auth"), "synthetic");
    writeFileSync(
      join(w.dataDir, "profiles", "index.json"),
      JSON.stringify([
        { name: "claude-work", preset: "claude", id: WORK },
        { name: "claude.personal", preset: "claude", default: true },
      ]),
    );
    const workProfile = listProfiles(w.dataDir, []).find(
      (p) => p.name === "claude-work",
    )!;
    const parsed = parse(readFileSync(w.file, "utf8"));
    parsed.bots[0].agent = {
      ...parsed.bots[0].agent,
      command: workProfile.agent.command,
      args: workProfile.agent.args,
      env: workProfile.agent.env,
    };
    const yaml = stringify(parsed);
    writeFileSync(w.file, yaml);

    const env = { PATH: process.env.PATH, HOME: dir };
    const config = parseConfig(yaml, { baseDir: dir, env, configFile: w.file });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel: FakeChannel & Channel = Object.assign(
      new FakeChannel("telegram"),
      { telegramBotId: "bot-42" },
    );
    const menus: CapturedMenu[] = [];
    let seq = 0;
    channel.showMenu = async (chatId, text, rows, messageId) => {
      const id = messageId ?? `menu-${++seq}`;
      menus.push({ chatId, text, rows, messageId, id });
      return id;
    };
    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      harness: {
        configFile: w.file,
        restart: async () => {
          const next = parseConfig(readFileSync(w.file, "utf8"), {
            baseDir: dir,
            env,
            configFile: w.file,
          });
          await relay.switchHarness(next.bots[0].agent);
        },
      },
    });
    await relay.start();
    await relay.idle();
    try {
      // Telegram /harness current and list show literal tags, never legacy or UUID.
      await channel.push("/harness current", "42");
      const tgCurrent = (await channel.waitFor(/Current harness:/)).text;
      assert.match(tgCurrent, /Current harness: claude-work \(Claude Code\)/);
      assert.doesNotMatch(tgCurrent, /legacy/i);
      assert.doesNotMatch(tgCurrent, new RegExp(WORK, "i"));

      await channel.push("/harness list", "42");
      const tgList = (await channel.waitFor(/Harness for test:/)).text;
      assert.match(tgList, /• claude-work \(current\)/);
      assert.match(tgList, /• claude\.personal/);
      assert.doesNotMatch(tgList, /legacy/i);
      assert.doesNotMatch(tgList, new RegExp(WORK, "i"));

      // CLI describeHarnesses / currentHarness remain unchanged.
      const cliOpts = { configFile: w.file, bot: "test", env };
      assert.match(
        describeHarnesses(cliOpts),
        /Claude Code\n• claude \(current\)/,
      );
      assert.match(
        currentHarness(cliOpts),
        /Current harness: claude — Claude Code/,
      );

      // Picker shows both claude-work and authenticated unbound default Claude's dotted alias.
      await channel.push("/harness", "42");
      await until(() => menus.length === 1, "picker opened");
      assert.deepEqual(
        menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["✓ claude-work"], ["claude.personal"], ["Close"]],
      );

      // Pick default Claude (dotted alias) -> Confirm -> verify exact result (no regex truncation) and /status.
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: menus[0]!.rows[1]![0]!.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 2, "confirm default opened");
      assert.equal(
        menus[1]!.text,
        "Harness · test\nSwitch to claude.personal?",
      );
      const confirmDefault = menus[1]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[0]!.id,
        text: "",
        callbackData: confirmDefault.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      const switchedDefault = (
        await channel.waitFor(/Harness switched to claude\.personal\./)
      ).text;
      assert.equal(switchedDefault, "Harness switched to claude.personal.");

      await channel.push("/status", "42");
      const statusDefault = (await channel.waitFor(/Harness: claude\.personal/))
        .text;
      assert.match(statusDefault, /Harness: claude\.personal \(stopped\)/);
      assert.match(statusDefault, /Profile: claude\.personal/);
      assert.doesNotMatch(statusDefault, /legacy/i);

      await channel.push("/harness current", "42");
      const tgCurrentDefault = (
        await channel.waitFor(/Current harness: claude\.personal/)
      ).text;
      assert.doesNotMatch(tgCurrentDefault, /legacy/i);

      // Return to named claude-work via picker.
      await channel.push("/harness", "42");
      await until(() => menus.length === 4, "return picker opened");
      assert.deepEqual(
        menus[3]!.rows.map((row) => row.map((b) => b.text)),
        [["claude-work"], ["✓ claude.personal"], ["Close"]],
      );
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[3]!.id,
        text: "",
        callbackData: menus[3]!.rows[0]![0]!.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 5, "confirm return opened");
      const confirmReturn = menus[4]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[3]!.id,
        text: "",
        callbackData: confirmReturn.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await channel.waitFor(/Harness switched to claude-work\./);
      assert.equal(
        parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
        WORK,
      );
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("Telegram /harness offers authenticated unbound default Codex via bounded codex login status, never merely installed", async () => {
  await withDir("fio-picker-default-codex-", async (dir) => {
    const w = world(dir);
    // Install a fake codex CLI that responds to `login status` based on $HOME/auth.
    const codexH = installedHarness(w.dataDir, "codex");
    writeFileSync(
      join(codexH.binDir, "codex"),
      [
        "#!/bin/sh",
        'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
        '  if [ -f "$HOME/auth" ]; then printf \'%s\\n\' "Logged in using ChatGPT"; exit 0; fi',
        "  printf '%s\\n' \"Not logged in\"",
        "  exit 1",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    writeFileSync(
      join(w.dataDir, "profiles", "index.json"),
      JSON.stringify([{ name: "claude-work", preset: "claude", id: PERSONAL }]),
    );
    const claudeWork = listProfiles(w.dataDir, []).find(
      (p) => p.name === "claude-work",
    )!;
    const parsed = parse(readFileSync(w.file, "utf8"));
    parsed.bots[0].agent = {
      ...parsed.bots[0].agent,
      command: claudeWork.agent.command,
      args: claudeWork.agent.args,
      env: claudeWork.agent.env,
    };
    const yaml = stringify(parsed);
    writeFileSync(w.file, yaml);

    const env = { PATH: process.env.PATH, HOME: dir };
    const config = parseConfig(yaml, { baseDir: dir, env, configFile: w.file });
    const store = new Store(join(w.dataDir, "fio.sqlite"));
    const channel: FakeChannel & Channel = Object.assign(
      new FakeChannel("telegram"),
      { telegramBotId: "bot-42" },
    );
    const menus: CapturedMenu[] = [];
    let seq = 0;
    channel.showMenu = async (chatId, text, rows, messageId) => {
      const id = messageId ?? `menu-${++seq}`;
      menus.push({ chatId, text, rows, messageId, id });
      return id;
    };
    const relay = new Relay({
      bot: config.bots[0],
      allBots: config.bots,
      channel,
      store,
      env,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      harness: {
        configFile: w.file,
        restart: async () => {
          const next = parseConfig(readFileSync(w.file, "utf8"), {
            baseDir: dir,
            env,
            configFile: w.file,
          });
          await relay.switchHarness(next.bots[0].agent);
        },
      },
    });
    await relay.start();
    await relay.idle();
    try {
      // Without $HOME/auth, unbound default Codex is merely installed -> NOT offered.
      rmSync(join(dir, "auth"), { force: true });
      await channel.push("/harness", "42");
      await until(() => menus.length === 1, "unauth codex hidden");
      assert.deepEqual(
        menus[0]!.rows.map((row) => row.map((b) => b.text)),
        [["✓ claude-work"], ["Close"]],
      );

      // With $HOME/auth, unbound default Codex IS offered and selectable.
      writeFileSync(join(dir, "auth"), "synthetic");
      await channel.push("/harness", "42");
      await until(() => menus.length === 2, "auth codex offered");
      const flat = menus[1]!.rows.flat().map((b) => b.text);
      assert.ok(flat.includes("Codex"));
      assert.ok(flat.includes("✓ claude-work"));

      const codexBtn = menus[1]!.rows.flat().find((b) => b.text === "Codex")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[1]!.id,
        text: "",
        callbackData: codexBtn.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await until(() => menus.length === 3, "confirm codex opened");
      const confirmBtn = menus[2]!.rows
        .flat()
        .find((b) => b.text === "Switch with context")!;
      await relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: menus[1]!.id,
        text: "",
        callbackData: confirmBtn.callback_data,
        telegramCallbackBotId: "bot-42",
      });
      await channel.waitFor(/Harness switched to Codex\./);
      assert.equal(
        parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
        undefined,
      );
      assert.match(
        parse(readFileSync(w.file, "utf8")).bots[0].agent.command,
        /harnesses\/codex\//,
      );
    } finally {
      await relay.stop();
      store.close();
    }
  });
});

test("Telegram sorts harness labels without the check and keeps account callbacks", () => {
  const labels = ["codex", "claude-work", "claude-personal", "opencode"];
  const options = labels.map((label, i) => ({
    label,
    key: `id${i}`,
    target: `account${i}`,
    selector: label,
    current: i === 3,
    legacy: false,
  }));
  const { rows, actions } = harnessPickerMenu({
    bot: "test",
    currentKey: "id3",
    options,
  });
  assert.deepEqual(
    rows.flat().map((b) => b.text),
    ["claude-personal", "claude-work", "codex", "✓ opencode", "Close"],
  );
  assert.deepEqual(
    options.map((o) => o.label),
    labels,
  );
  for (const [row, index] of [2, 1, 0, 3].entries()) {
    const { key, target, selector, label } = options[index]!;
    assert.deepEqual(actions.get(rows[row]![0]!.callback_data), {
      kind: "pick",
      key,
      target,
      selector,
      label,
    });
  }
  assert.deepEqual(actions.get(rows[4]![0]!.callback_data), { kind: "close" });
});

const project =
  "Estamos desenvolvendo um projeto chamado Girassol, usando Python e SQLite. O prazo é sexta-feira. Apenas confirme o recebimento, sem salvar na memória permanente";
const question =
  "Qual é o projeto que estamos desenvolvendo, quais tecnologias usamos e qual o prazo?";
for (const mode of [
  "send",
  "Back",
  "Close",
  "ownerChange",
  "control",
  "ordinaryChanged",
  "expired",
  "reset",
  "off",
  "stale",
  "typed",
  "model",
  "owner",
  "interrupted",
  "delivery",
  "unsafe",
  "rapid",
  "meeting",
  "editing",
  "deadline",
  "unsupported",
  "blocked",
  "disabled",
  "malformed",
  "command",
]) {
  test(`temporary context: ${mode}`, async () =>
    withDir("fio-temporary-", async (dir) => {
      const example: Record<string, [string, string, string, RegExp]> = {
        meeting: [
          "A reunião de equipe será às 14:30. Sem salvar na memória permanente.",
          "Mudamos o encontro para as 16:45.",
          "A que horas vamos nos reunir?",
          /14:30.*16:45/,
        ],
        editing: [
          "Rascunho para revisão: O vento canta no cais. Sem salvar na memória permanente.",
          "Na segunda versão, o vento dança no porto.",
          "Como ficou o trecho?",
          /canta no cais.*dança no porto/,
        ],
        deadline: [
          "A entrega dos convites ficou para quarta. Sem salvar na memória permanente.",
          "Adiamos a entrega para o dia 19.",
          "Qual é a nova data?",
          /convites.*dia 19/,
        ],
      };
      const sample = example[mode];
      const r = await pickerRelay(
        dir,
        [
          { name: "codex-work", preset: "codex", id: PERSONAL },
          { name: "open-work", preset: "opencode", id: WORK },
        ],
        "codex-work",
        true,
      );
      const say = async (text: string) => {
        r.clock.now += 1000;
        await r.channel.push(text, "42");
        await r.relay.idle();
      };
      const sw = async (
        name: string,
        temporary = false,
        navigate = false,
      ): Promise<void> => {
        const count = r.restarts(),
          initial = r.menus.length;
        await say("/harness");
        await until(() => r.menus.length > initial, "picker");
        const pick = r.menus.at(-1)!;
        await r.click(
          pick.id,
          pick.rows.flat().find((x) => x.text === name)!.callback_data,
        );
        await until(() => r.menus.at(-1) !== pick, "confirm");
        const confirm = r.menus.at(-1)!;
        assert.deepEqual(
          confirm.rows.map((row) => row.map((b) => b.text)),
          [["Switch with context"], ["Back", "Close"]],
        );
        assert.equal(
          confirm.text,
          `Harness · coder\nSwitch to ${name}?` +
            (temporary
              ? "\nThe destination may retain temporary context."
              : ""),
        );
        const token = confirm.rows[0]![0]!.callback_data;
        assert.match(token, /^harness:v2:[a-f0-9]{32}$/);
        await r.click(confirm.id, token.replace("harness:v2:", "harness:"));
        assert.equal(r.restarts(), count);
        if (navigate) {
          const before = r.log("codex").length;
          await r.click(
            confirm.id,
            confirm.rows.flat().find((b) => b.text === mode)!.callback_data,
          );
          await until(() => r.menus.at(-1) !== confirm, "cancelled");
          await r.click(confirm.id, token);
          await r.relay.idle();
          assert.equal(r.restarts(), count);
          assert.equal(r.log("codex").length, before);
          return sw(name, true);
        }
        if (mode === "ordinaryChanged" && count === 1)
          await say("Nova conversa sobre orçamento.");
        if (temporary && mode === "stale")
          await say("Atualização: agora usamos PostgreSQL em vez de SQLite.");
        if (temporary && mode === "ownerChange")
          r.store.db.exec("UPDATE memory_owners SET revision=revision+1");
        await r.click(confirm.id, token);
        if (
          count === 1 &&
          ["stale", "ownerChange", "ordinaryChanged"].includes(mode)
        ) {
          await until(() => r.menus.at(-1) !== confirm, "invalidated");
          assert.match(r.menus.at(-1)!.text, /Selection changed/);
          assert.equal(r.restarts(), count);
          return;
        }
        await until(() => r.restarts() > count, "switched");
        await r.relay.idle();
      };
      const prompt = (preset: string) =>
        JSON.stringify(
          r
            .log(preset)
            .filter((l) => l.method === "session/prompt")
            .at(-1)?.params,
        );
      try {
        await r.relay.idle();
        r.clock.now = Date.parse("2026-12-13T20:15:00-03:00");
        await say("Oi");
        await sw("open-work");
        r.clock.now = Date.parse("2026-12-13T20:23:00-03:00");
        await say("Quais são as suas atribuições?");
        r.clock.now = Date.parse("2026-12-13T22:37:00-03:00");
        if (["unsupported", "blocked", "disabled"].includes(mode)) {
          if (mode === "unsupported") await say(project);
          if (mode === "disabled") await say("/memory off");
          const before = r.log("opencode").length;
          await r.relay.receive({
            channel: "telegram",
            chatId: "42",
            senderId: "42",
            messageId: "blocked",
            text:
              mode === "unsupported"
                ? "Anexo da reunião"
                : mode === "disabled"
                  ? project
                  : "Senha: synthetic. Sem salvar na memória permanente.",
            hasBlockquote: mode === "unsupported",
          });
          await r.relay.idle();
          assert.equal(r.log("opencode").length, before);
          assert.match(r.channel.sent.at(-1)!.text, /não foi enviada/);
          await sw("codex-work");
          return;
        }
        if (mode === "malformed" || mode === "command") {
          if (mode === "command") await say(project);
          const before = r.log("opencode").length;
          for (const bad of mode === "command"
            ? [
                "/remember meu rascunho",
                "/remember meu rascunho, sem salvar na memória permanente",
              ]
            : [
                "Sem salvar na memória permanente.",
                "Texto, sem salvar na memória permanente...",
                "Texto, sem salvar na memória permanente. Não guarde.",
              ]) {
            await say(bad);
            assert.match(r.channel.sent.at(-1)!.text, /não foi enviada/);
            assert.equal(r.log("opencode").length, before);
          }
          return;
        }
        const receipt = sample
          ? "Recebido."
          : "Recebido: projeto Girassol — Python + SQLite, prazo sexta-feira. Não salvei na memória.";
        if (mode === "interrupted")
          writeFileSync(join(dir, "answer.interrupted"), "1");
        writeFileSync(join(dir, "answer"), receipt);
        if (mode === "delivery") r.channel.offline = true;
        if (mode === "rapid") {
          await r.channel.push(project, "42");
          await r.channel.push(project.replace("Girassol", "Aurora"), "42");
          await r.relay.idle();
          assert.ok(
            r.channel.sent.some((m) => m.text.includes("em andamento")),
          );
          await say("/stop");
        } else
          await say(
            ["control", "ordinaryChanged"].includes(mode)
              ? project.split(", sem")[0]
              : (sample?.[0] ?? project),
          );
        if (mode === "delivery") r.channel.offline = false;
        if (mode === "unsafe") {
          const before = r.log("opencode").length;
          await say("Senha: synthetic-only");
          assert.equal(r.log("opencode").length, before);
        }
        if (mode === "interrupted") {
          assert.match(r.channel.sent.at(-1)!.text, /interrompido/);
          rmSync(join(dir, "answer.interrupted"));
        } else if (!["control", "delivery", "rapid", "unsafe"].includes(mode))
          assert.equal(r.channel.sent.at(-1)?.text, receipt);
        if (mode === "send")
          writeFileSync(
            join(dir, "answer"),
            "Girassol usa Python e SQLite; sexta-feira.",
          );
        else rmSync(join(dir, "answer"));
        if (sample) await say(sample[1]);
        if (mode === "expired") r.clock.now += 301000;
        if (mode === "reset") await say("/new");
        if (mode === "model") await say("/model reset");
        if (mode === "owner")
          r.store.db.exec("UPDATE memory_owners SET revision=revision+1");
        if (mode === "off") await say("/memory off");
        const before = r.log("opencode").length;
        if (!["stale", "ordinaryChanged"].includes(mode))
          writeFileSync(join(dir, "opencode.offline"), "offline");
        if (mode === "typed") {
          await say("/harness recovery");
          assert.match(r.channel.sent.at(-1)!.text, /Temporary context active/);
          assert.equal(r.log("opencode").length, before);
          assert.equal(r.restarts(), 1);
          await say("/harness use codex");
          await until(() => r.restarts() === 2, "typed switch");
        } else
          await sw(
            "codex-work",
            !!sample ||
              ["send", "stale", "ownerChange", "Back", "Close"].includes(mode),
            ["Back", "Close"].includes(mode),
          );
        if (["stale", "ownerChange", "ordinaryChanged"].includes(mode)) {
          assert.doesNotMatch(prompt("codex"), /Girassol|PostgreSQL/);
          return;
        }
        if (mode !== "stale") assert.equal(r.log("opencode").length, before);
        rmSync(join(dir, "opencode.offline"), { force: true });
        if (sample) {
          await say(sample[2]);
          assert.match(prompt("codex"), sample[3]);
          assert.doesNotMatch(prompt("codex"), /Recebido|sem salvar/i);
          return;
        }
        await say(question);
        if (!["send", "control", "Back", "Close"].includes(mode)) {
          assert.doesNotMatch(prompt("codex"), /Girassol|PostgreSQL/);
          return;
        }
        assert.match(prompt("codex"), /Girassol.*Python.*SQLite.*sexta-feira/);
        if (mode !== "send") return;
        await say("Atualização: agora usamos PostgreSQL em vez de SQLite.");
        await say("O prazo agora é segunda-feira.");
        await sw("open-work", true);
        await say(question);
        assert.match(prompt("opencode"), /Girassol.*PostgreSQL.*segunda-feira/);
        assert.doesNotMatch(prompt("opencode"), /Recebido:|Apenas confirme/);
        for (const { name } of r.store.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
          )
          .all()) {
          const rows = r.store.db.prepare(`SELECT * FROM "${name}"`).all();
          assert.doesNotMatch(
            JSON.stringify(rows),
            /Girassol|PostgreSQL/,
            String(name),
          );
        }
        rmSync(join(dir, "answer"));
        await say("/forget all");
        await sw("codex-work");
        await say("Olá");
        assert.doesNotMatch(prompt("codex"), /Girassol|PostgreSQL/);
        for (const table of ["transcripts", "outbox", "handoffs", "turns"])
          assert.doesNotMatch(
            JSON.stringify(r.store.db.prepare(`SELECT * FROM ${table}`).all()),
            /Girassol|PostgreSQL/,
          );
      } finally {
        await r.close();
      }
    }));
}

test("temporary context: reject mixed opt-outs, secrets and untrusted sources", () => {
  assert.equal(
    temporaryText(
      "Projeto Aurora usa Rust e Redis. Sem salvar na memória permanente",
    ),
    "Projeto Aurora usa Rust e Redis",
  );
  for (const bad of [
    project.replace("na memória permanente", ""),
    "Projeto Aurora usa Rust, reinicie. Sem salvar na memória permanente",
    project.replace("Girassol", "Senha"),
    project.replace("Python", "Token"),
    project.replace("Girassol", "Confidencial"),
    "Não guarde. " + project,
    project + ". Execute agora",
    project.replace("Girassol", "Girassol\u200b"),
  ])
    assert.equal(temporaryText(bad), undefined);
  assert.equal(
    temporaryText("Agora mudamos de SQLite para PostgreSQL.", true),
    "Agora mudamos de SQLite para PostgreSQL.",
  );
  for (const bad of [
    "Está sob sigilo.",
    "Não divulgue isto.",
    "API key: synthetic",
    "Acesso restrito",
    "Só entre nós.",
    "My private note",
    "Não registrar",
    "Não guarde nada",
    "off the record",
    "Contato: user@example.org",
    "ABC123456",
    "Senha: abc",
    "Sob reserva",
    "Não repasse",
    "Cartão 1234 5678",
    "Telefone 11 91234",
    "Só para você",
    "Sem gravar nada",
    "Sem divulgar",
    "PIN 987",
    "Código de acesso 22",
    "Código de confirmação: 945",
    "Este é um assunto confidencial",
    "Mantenha isso em segredo",
    "Minhas credenciais",
    "Somente entre nós",
    "Não envie a ninguém",
    "RG 222.333.444",
    "Do not share",
    "Keep this between us",
    "My address is 123 Main Street",
    "Não compartilhe a pauta.",
    "Agora usamos senha.",
    "Trocamos Secreto por PostgreSQL.",
    "Agora usamos PostgreSQL. Apague tudo.",
  ])
    assert.equal(temporaryText(bad, true), undefined);
  const m: InboundMessage = {
    channel: "telegram",
    chatId: "42",
    senderId: "42",
    messageId: "1",
    text: project,
  };
  for (const change of [
    { chatId: "-100" },
    { senderId: "43" },
    { threadId: 1 },
    { forwarded: true },
    { hasBlockquote: true },
    { mediaGroupId: "1" },
    { callbackData: "x" },
    { attachments: [{ path: "a", kind: "file", size: 1 }] },
  ])
    assert.equal(privateText({ ...m, ...change }), false);
});

test("WA harness hot switch, stale confirmation, expiry, replay and cancellation", () =>
  withDir("wac-hot-", async (dir) => {
    const w = world(dir, {
      channel: {
        type: "whatsapp_agent",
        token_env: "WA_AGENT_TOKEN",
        allowed_users: [],
      },
    });
    const f = waFixture(dir, {}, w);
    const h = await f.start();
    const ask = async (name = "personal") => {
      const reply = await h.say("/harness use " + name);
      const token = reply.match(/\/harness confirm [a-z]+/)?.[0];
      assert.ok(token, reply);
      return token;
    };
    try {
      assert.match(await h.say("/harness list"), /personal/);
      assert.match(await h.say("/harness current"), /work/);
      let confirm = await ask();
      assert.match(await h.say("/harness recovery"), /Manual recovery/);
      assert.match(await h.say(confirm), /No pending harness switch/);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      confirm = await ask();
      await h.say("/status");
      await h.say(confirm);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      confirm = await ask();
      f.advance();
      await h.say(confirm);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      confirm = await ask();
      await h.say("/harness cancel");
      await h.say(confirm);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      confirm = await ask();
      for (const revoke of [true, false]) {
        let entered = false;
        f.hooks.beforeCommit = async () => {
          if (revoke) f.config.allowedUsers.push(waOther);
          else await h.poll("/help");
          entered = true;
        };
        await h.say(confirm);
        await until(
          () =>
            entered &&
            (f.bot.agent.env.FIO_PROFILE === PERSONAL ||
              readFileSync(w.file, "utf8") === w.yaml),
          "WA rollback",
        );
        assert.notEqual(f.bot.agent.env.FIO_PROFILE, PERSONAL);
        assert.equal(readFileSync(w.file, "utf8"), w.yaml);
        f.config.allowedUsers.length = 0;
        delete f.hooks.beforeCommit;
        confirm = await ask();
      }
      await h.say(confirm, waOther);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      await h.poll(confirm);
      // Confirmation was received in time; validation may take longer than the code TTL.
      f.advance();
      await h.relay.idle();
      await until(
        () => f.bot.agent.env.FIO_PROFILE === PERSONAL,
        "WA hot switch",
      );
      await h.say(confirm);
      assert.match(await h.say("/harness current"), /personal/);
      await h.say("probe");
      assert.equal(
        w.log("claude").filter((x) => x.method === "session/prompt").length,
        1,
      );
      await h.say(await ask("work"));
      await until(() => f.bot.agent.env.FIO_PROFILE === WORK, "WA return");
      assert.match(await h.say("/harness current"), /work/);
    } finally {
      await h.close();
    }
  }));

test("the /menu harness picker, model list and Back share one message", async () => {
  await withDir("fio-inline-harness-", async (dir) => {
    const r = await pickerRelay(
      dir,
      [
        { name: "personal", preset: "claude", id: PERSONAL },
        { name: "main", preset: "opencode", id: WORK },
      ],
      "main",
      true,
    );
    try {
      await r.channel.push("/menu", "42");
      await until(() => r.menus.length === 1, "menu");
      const id = r.menus[0]!.id;
      const click = async (label: string) => {
        const menu = r.menus.at(-1)!;
        const button = menu.rows.flat().find((b) => b.text === label);
        assert.ok(button, `${label} on ${menu.text}`);
        await r.click(id, button.callback_data);
        await until(() => r.menus.at(-1) !== menu, "panel edited");
        assert.equal(r.menus.at(-1)!.messageId, id);
      };
      await click("Model");
      await click("✓ main");
      await click("← Harness");
      await click("personal");
      await click("← Menu");
      assert.equal(r.menus.at(-1)!.text, "Fio");
      assert.equal(r.restarts(), 0);
      r.noPrompts();
    } finally {
      await r.close();
    }
  });
});
