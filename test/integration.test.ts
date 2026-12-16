import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { administer } from "../src/bots.js";
import { inspectConfig } from "../src/config.js";
import { harness as installedHarness } from "../src/harnesses.js";
import {
  currentHarness,
  describeHarnesses,
  harnessKey,
  HarnessSwitchError,
  prepareSetupSwitch,
  prepareSwitch,
} from "../src/harness-switch.js";
import { listProfiles } from "../src/profiles.js";
import { listenRestart } from "../src/restart.js";
import { Store } from "../src/store.js";
import { FAKE_AGENT, TSX, withDir } from "./helpers.js";

const WORK = "11111111-1111-4111-8111-111111111111";
const PERSONAL = "22222222-2222-4222-8222-222222222222";
const POCKET = "33333333-3333-4333-8333-333333333333";
const CLAUDE_WORK = "44444444-4444-4444-8444-444444444444";

type LogLine = { method: string; params: Record<string, unknown> };

function setupWorld(dir: string, extra: Record<string, unknown> = {}) {
  const dataDir = join(dir, "data");
  const defaultHome = join(dir, "default-home");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(defaultHome, { recursive: true });
  for (const preset of ["codex", "claude", "gemini", "pi"]) {
    const h = installedHarness(dataDir, preset);
    mkdirSync(h.binDir, { recursive: true });
    const script = [
      "#!/bin/sh",
      '[ -f "$HOME/auth" ] || [ -f "$HOME/acp-accept-unauth" ] || export FAKE_AUTH_REQUIRED=1',
      '[ -f "$HOME/info" ] && export FAKE_AGENT_INFO="$(cat "$HOME/info")"',
      '[ -f "$HOME/reject-mcp" ] && export FAKE_REJECT_MCP=1',
      '[ -f "$HOME/http" ] && export FAKE_HTTP=1',
      "export FAKE_OPTIONS=full",
      '[ -f "$HOME/reject-options" ] && export FAKE_OPTIONS=reject',
      '[ -f "$HOME/ignore-options" ] && export FAKE_OPTIONS=ignore',
      `export FAKE_AGENT_LOG=${join(dir, preset + ".jsonl")}`,
      '[ -f "$HOME/ignore-recheck" ] && [ -s "$FAKE_AGENT_LOG" ] && export FAKE_OPTIONS=ignore',
      `export FAKE_AGENT_STATE=${join(dir, "state-" + preset)}`,
      `exec ${process.execPath} --import ${TSX} ${FAKE_AGENT}`,
      "",
    ].join("\n");
    writeFileSync(h.agent.command, script, { mode: 0o700 });
    const cliScript =
      preset === "claude"
        ? [
            "#!/bin/sh",
            "if [ -f \"$HOME/auth\" ]; then printf '%s\\n' '{\"loggedIn\":true}'; exit 0; fi",
            "printf '%s\\n' '{\"loggedIn\":false}'",
            "exit 1",
            "",
          ].join("\n")
        : "#!/bin/sh\nexit 0\n";
    if (h.preset.bin !== preset)
      writeFileSync(join(h.binDir, preset), cliScript, { mode: 0o700 });
  }
  mkdirSync(join(dataDir, "profiles"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dataDir, "profiles", "index.json"),
    JSON.stringify([
      { name: "main", preset: "codex", id: WORK },
      { name: "personal", preset: "claude", id: PERSONAL },
      { name: "work", preset: "claude", id: CLAUDE_WORK },
      { name: "pocket", preset: "pi", id: POCKET },
    ]),
  );
  for (const id of [WORK, PERSONAL, CLAUDE_WORK, POCKET]) {
    mkdirSync(join(dataDir, "profiles", id), { mode: 0o700 });
    writeFileSync(join(dataDir, "profiles", id, "auth"), "synthetic");
  }
  const codexProfile = listProfiles(dataDir, []).find(
    (p) => p.agent.env.FIO_PROFILE === WORK,
  )!;
  const file = join(dir, "fio.yaml");
  const yaml =
    "# keep comment\n" +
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
            command: codexProfile.agent.command,
            args: codexProfile.agent.args,
            env: codexProfile.agent.env,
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
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: defaultHome,
    BOT_TOKEN: "123:synthetic-secret-token",
  };
  const home = (id: string) => join(dataDir, "profiles", id);
  const log = (preset: string): LogLine[] => {
    const path = join(dir, preset + ".jsonl");
    try {
      return readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogLine);
    } catch {
      return [];
    }
  };
  const backups = () =>
    readdirSync(dir).filter((name) => name.startsWith("fio.yaml.bak-"));
  return { dataDir, defaultHome, file, yaml, env, home, log, backups };
}

async function runGuided(
  t: TestContext,
  file: string,
  env: NodeJS.ProcessEnv,
  answers: string[],
) {
  const prev = process.env;
  process.env = env;
  const logs: string[] = [];
  const spy = t.mock.method(console, "log", (line: string) => logs.push(line));
  const queue = [...answers];
  const server = await listenRestart(
    file,
    join(file, "../data"),
    async () => {},
  );
  const end = new Error("End of synthetic input after rejected save");
  try {
    const ask = async (prompt: string, fallback = "") => {
      if (
        /^(Model|Thinking).*Enter keeps current/i.test(prompt) &&
        queue[0] !== "deep"
      )
        return "";
      if (
        !queue.length &&
        prompt === "Choice" &&
        logs.includes("Fio was not restarted. Unsaved drafts are kept.")
      )
        throw end;
      logs.push(prompt + (fallback ? ` [${fallback}]` : ""));
      assert.ok(queue.length, "Missing input for: " + prompt);
      return queue.shift()! || fallback;
    };
    const read = async (prompt: string) => {
      logs.push(prompt);
      assert.ok(queue.length, "Missing input for: " + prompt);
      return queue.shift()!;
    };
    await administer(file, ask, read).catch((e) => {
      if (e !== end) throw e;
    });
    assert.deepEqual(queue, []);
    const output = logs.join("\n");
    assert.doesNotMatch(output, /synthetic-secret/);
    return output;
  } finally {
    server.close();
    spy.mock.restore();
    process.env = prev;
  }
}

test("compact CLI help and fio setup harness both work after merge resolution", async () => {
  await withDir("fio-int-cli-", async (dir) => {
    const w = setupWorld(dir);
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
        encoding: "utf8",
        env: w.env,
      });

    const help = cli("--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(
      help.output.join(""),
      /fio setup \[--config fio\.yaml\].*harnesses, bots, and search & extract/i,
    );
    assert.match(
      help.stdout,
      /Scripted setup: fio setup agent \| mcp \| harness/,
    );
    assert.match(help.stdout, /\bfio setup web\b/);
    assert.ok(help.stdout.trim().split("\n").length <= 12);

    const listed = cli(
      "setup",
      "harness",
      "--config",
      w.file,
      "--bot",
      "test",
      "--list",
    );
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Codex\n• codex \(current\)/);
    assert.match(
      listed.stdout,
      /Claude Code\n• claude personal\n• claude work/,
    );
  });
});

test("unknown top-level commands fail before loading config or looking up a bot", async () => {
  await withDir("fio-int-cli-", async (dir) => {
    for (const file of [join(dir, "missing.yaml"), "fio.example.yaml"]) {
      const result = spawnSync(
        process.execPath,
        ["--import", TSX, "src/main.ts", "unknown", "--config", file],
        { encoding: "utf8" },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^unknown command "unknown"\n\nUsage:/);
    }
  });
});

test("guided setup shows flat account tags, explicit legacy, current highlight, Enter keeps, no silent fallback, new bot preserves IDs", async (t) => {
  await withDir("fio-int-selector-", async (dir) => {
    const w = setupWorld(dir);

    // Inspect existing bot harness menu, test Enter keeps and no silent fallback.
    const out = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude",
      "1",
      "gemini",
      "1",
      "personal",
      "1",
      "claude-default",
      "1",
      "5",
      "s",
      "s",
      "s",
    ]);

    assert.match(out, /1 - Harness\s+Codex · main/);
    const firstMenu = out.split("Harness (Enter keeps current)")[0]!;
    assert.match(
      firstMenu,
      /1 - Codex · main \(current\)\n2 - Claude Code · personal\n3 - Claude Code · work\n4 - Pi · pocket/,
    );
    assert.match(firstMenu, /• Gemini CLI · installed, no named account/);
    assert.match(firstMenu, /Add an account in Harnesses first[.]/);
    assert.doesNotMatch(firstMenu, /legacy|\d+ - Gemini CLI|^Claude Code$/im);
    assert.match(
      out,
      /Multiple Claude Code accounts.*claude personal.*claude work/,
    );
    assert.match(
      out,
      /No named Gemini CLI account is configured. Use the explicit legacy path: gemini legacy/,
    );
    assert.match(out, /harness-first.*claude personal/i);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.deepEqual(w.backups(), []);
    assert.deepEqual(w.log("codex"), []);
    assert.deepEqual(w.log("claude"), []);

    // b at the saved harness picker or the custom command backs out without ACP.
    const backOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "b",
      "1",
      "c",
      "b",
      "s",
      "s",
      "s",
    ]);
    assert.doesNotMatch(backOut, /Arguments as a JSON list/);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.deepEqual(w.backups(), []);
    assert.deepEqual(w.log("codex"), []);
    assert.deepEqual(w.log("claude"), []);

    // Only an explicit Enter on the current harness opens model/effort discovery.
    await runGuided(t, w.file, w.env, ["2", "2", "1", "1", "", "s", "s", "s"]);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.deepEqual(w.backups(), []);
    assert.deepEqual(w.log("claude"), []);
    assert.deepEqual(
      w.log("codex").map((r) => r.method),
      [
        "initialize",
        "session/new",
        "initialize",
        "session/new",
        "session/set_config_option",
      ],
    );

    // New bot flow preserves exact profile UUIDs and supports explicit legacy without implicit fallback.
    const createOut = await runGuided(t, w.file, w.env, [
      "2",
      "1",
      "1",
      "fresh-claude",
      "2",
      "3",
      "3",
      "2",
      "synthetic-wa-1",
      "s",
      "1",
      "1",
      "fresh-gemini",
      "2",
      "gemini",
      "2",
      "gemini legacy",
      "3",
      "2",
      "synthetic-wa-2",
      "s",
      "s",
      "s",
    ]);
    assert.match(createOut, /No named Gemini CLI account.*gemini legacy/);
    const saved = parse(readFileSync(w.file, "utf8")).bots;
    assert.equal(saved.length, 3);
    assert.equal(saved[1].name, "fresh-claude");
    assert.equal(saved[1].agent.env.FIO_PROFILE, CLAUDE_WORK);
    assert.equal(saved[2].name, "fresh-gemini");
    assert.equal(saved[2].agent.env.FIO_PROFILE, undefined);
    assert.match(saved[2].agent.command, /harnesses\/gemini\//);
  });
});

test("only managed defaults in use are numbered, including another disabled bot", async (t) => {
  await withDir("fio-defaults-", async (dir) => {
    const w = setupWorld(dir);
    const doc = parse(w.yaml);
    const legacy = installedHarness(w.dataDir, "gemini").agent;
    const other = {
      name: "old",
      enabled: false,
      channel: { type: "console" },
      agent: legacy,
    };
    doc.bots.push(other);
    for (const args of [[], legacy.args]) {
      other.agent = { ...legacy, args };
      writeFileSync(w.file, stringify(doc));
      const out = await runGuided(t, w.file, w.env, [
        "1",
        "b",
        "2",
        "2",
        "1",
        "1",
        "b",
        "b",
        "b",
        "s",
      ]);
      if (!args.length) {
        assert.doesNotMatch(out, /Gemini CLI · default in use|5 - Gemini CLI/);
      } else {
        assert.match(out, /Gemini CLI · default in use \(read-only\)/);
        assert.match(out, /5 - Gemini CLI \(legacy default\)/);
      }
    }
    writeFileSync(join(w.defaultHome, "auth"), "synthetic");
    const switched = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "5",
      "s",
      "s",
      "s",
    ]);
    assert.match(switched, /Harness switched to gemini legacy/);
    const current = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "5",
      "s",
      "s",
      "s",
    ]);
    assert.match(current, /1 - Harness +Gemini CLI \(legacy default\)/);
    assert.match(current, /5 - Gemini CLI \(legacy default\) \(current\)/);
    assert.deepEqual(
      parse(readFileSync(w.file, "utf8")).bots[0].agent.env,
      legacy.env,
    );
    assert.equal(w.backups().length, 1);
  });
});

test("switching an existing bot in guided setup enforces every #23 validation check and leaves disk untouched on failure", async (t) => {
  await withDir("fio-int-validate-", async (dir) => {
    const w = setupWorld(dir, {
      mcp_servers: [{ name: "local", command: "/bin/true" }],
    });

    // 1. Unauthenticated Claude fails closed even when claude-agent-acp accepts session/new.
    rmSync(join(w.home(PERSONAL), "auth"));
    writeFileSync(join(w.home(PERSONAL), "acp-accept-unauth"), "");
    const unauthOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "2",
      "s",
      "s",
      "s",
    ]);
    assert.match(
      unauthOut,
      /Authentication required for Claude Code profile personal\. Run fio login personal\./,
    );
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.deepEqual(w.backups(), []);
    writeFileSync(join(w.home(PERSONAL), "auth"), "synthetic");

    // 2. Explicit legacy Claude switch still validates default-account login.
    const legacyUnauthOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude legacy",
      "s",
      "s",
      "s",
    ]);
    assert.match(
      legacyUnauthOut,
      /Authentication required for the Claude Code default account/,
    );
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);

    // 3. Target rejecting MCP servers is refused.
    writeFileSync(join(w.home(PERSONAL), "reject-mcp"), "");
    const mcpRejectOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude personal",
      "s",
      "s",
      "s",
    ]);
    assert.match(mcpRejectOut, /session\/new with MCP.*invalid parameters/i);
    assert.doesNotMatch(mcpRejectOut, /rejected Fio's MCP servers/);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    rmSync(join(w.home(PERSONAL), "reject-mcp"));

    // 4. pi-acp 0.0.36 rejects configured MCP servers (stdio or HTTP).
    const pkg = join(w.dataDir, "harnesses/pi/node_modules/pi-acp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"version":"0.0.36"}');
    writeFileSync(join(w.home(POCKET), "info"), "pi-coding-agent@1.0.0");
    const piRejectOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "pi",
      "s",
      "s",
      "s",
    ]);
    assert.match(
      piRejectOut,
      /pi-acp 0\.0\.36 does not forward MCP servers.*configured MCP/i,
    );
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);

    // 5. Concurrent switch lock prevents simultaneous guided switch.
    const held = await prepareSwitch({
      configFile: w.file,
      bot: "test",
      env: w.env,
      target: "claude personal",
      restart: async () => {},
    });
    try {
      const lockedOut = await runGuided(t, w.file, w.env, [
        "2",
        "2",
        "1",
        "1",
        "claude personal",
        "s",
        "s",
        "s",
      ]);
      assert.match(lockedOut, /already in progress/i);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    } finally {
      held.cancel();
    }

    // 6. Custom agent.env variables are never dropped by a guided switch.
    const customDoc = parse(w.yaml);
    customDoc.bots[0].agent.env.HTTPS_PROXY = "http://synthetic-secret.test";
    const customYaml = stringify(customDoc);
    writeFileSync(w.file, customYaml);
    const customEnvOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude personal",
      "s",
      "s",
      "s",
    ]);
    assert.match(customEnvOut, /agent\.env/);
    assert.doesNotMatch(customEnvOut, /HTTPS_PROXY|synthetic-secret/);
    assert.equal(readFileSync(w.file, "utf8"), customYaml);

    // 7. Restore clean YAML and verify HTTP MCP requires mcpCapabilities.http.
    const httpDoc = parse(w.yaml);
    httpDoc.bots[0].mcp_servers = [
      { name: "remote", type: "http", url: "https://mcp.example.test/mcp" },
    ];
    const httpYaml = stringify(httpDoc);
    writeFileSync(w.file, httpYaml);
    const httpOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude personal",
      "s",
      "s",
      "s",
    ]);
    assert.match(httpOut, /does not support HTTP MCP/i);
    assert.equal(readFileSync(w.file, "utf8"), httpYaml);
  });
});

test("guided switch refuses to drop an explicit model when save-time validation fails", async (t) => {
  await withDir("fio-choice-save-", async (dir) => {
    const w = setupWorld(dir);
    // Selection, fresh thinking discovery and the save-time recheck all apply the model.
    writeFileSync(join(w.home(POCKET), "ignore-recheck"), "");
    const output = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "pi",
      "deep",
      "s",
      "s",
      "s",
    ]);
    assert.deepEqual(
      w
        .log("pi")
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => r.params.value),
      ["deep", "deep", "deep"],
    );
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.deepEqual(w.backups(), []);
    assert.match(output, /model was not confirmed.*Nothing was changed/i);
    assert.doesNotMatch(output, /Harness switched|were cleared/);
  });
});

test("guided option validation distinguishes rejection and missing confirmation", async (t) => {
  for (const [mode, reason] of [
    ["ignore", /model was not confirmed/i],
    ["reject", /model.*rejected.*invalid parameters/i],
  ] as const)
    await withDir("fio-choice-check-", async (dir) => {
      const w = setupWorld(dir);
      writeFileSync(join(w.home(WORK), mode + "-options"), "");
      const output = await runGuided(t, w.file, w.env, [
        "2",
        "2",
        "1",
        "1",
        "",
        "deep",
        "b",
        "b",
        "s",
      ]);
      assert.match(output, /Closing ACP.*failed during option validation/is);
      assert.match(output, reason);
      assert.doesNotMatch(output, /bad option|Cannot inspect ACP/);
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    });
});

test("guided setup switch preserves session/prefs/storage invariants, per-account defaults, pi-acp warning, and fails closed on SQLite error", async (t) => {
  await withDir("fio-int-invariants-", async (dir) => {
    const w = setupWorld(dir);
    const pkg = join(w.dataDir, "harnesses/pi/node_modules/pi-acp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"version":"0.0.36"}');
    writeFileSync(join(w.home(POCKET), "info"), "pi-coding-agent@1.0.0");

    const memoryDir = join(w.dataDir, "bots", "test", "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "MEMORY.md"), "# Memory\n- keep me\n");

    // Seed pre-profile SQLite rows (harness='') before the first offline switch.
    const dbFile = join(w.dataDir, "fio.sqlite");
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`CREATE TABLE chat_preferences (bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      model TEXT, effort TEXT, PRIMARY KEY (bot, chat_id));
      CREATE TABLE sessions (id INTEGER PRIMARY KEY, bot TEXT NOT NULL, chat_id TEXT NOT NULL,
      session_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, context_used INTEGER,
      context_size INTEGER, ended_at INTEGER, end_reason TEXT);
      INSERT INTO chat_preferences VALUES ('test','42','gpt-x','high');
      INSERT INTO sessions (bot, chat_id, session_id, created_at, last_used_at) VALUES ('test','42','codex-1',1,1);`);
    legacy.close();

    // Switch codex -> claude personal via guided setup.
    const toClaude = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "2",
      "s",
      "s",
      "s",
    ]);
    assert.match(
      toClaude,
      /Harness switched to claude personal \(Claude Code\)/,
    );
    const afterClaude = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.match(readFileSync(w.file, "utf8"), /^# keep comment/);
    assert.equal(afterClaude.agent.env.FIO_PROFILE, PERSONAL);
    assert.equal(afterClaude.agent.model, undefined);
    assert.equal(afterClaude.agent.effort, undefined);
    assert.equal(afterClaude.agent.idle_exit_minutes, 7);
    assert.ok(!w.log("claude").some((l) => l.method === "session/prompt"));

    // Pre-profile rows belong to outgoing codex, not incoming claude.
    const store = new Store(dbFile);
    try {
      store.bindHarness("test", "profile:" + PERSONAL);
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

    // Switch claude personal -> pi (pi-acp 0.0.36, 0 MCP servers) -> succeeds with accurate warning.
    const toPi = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "pi",
      "s",
      "s",
      "s",
    ]);
    assert.match(toPi, /Harness switched to pi \(Pi\)/);
    assert.match(
      toPi,
      /pi-acp 0\.0\.36 does not forward MCP servers.*shared memory files are kept/i,
    );
    assert.equal(
      readFileSync(join(memoryDir, "MEMORY.md"), "utf8"),
      "# Memory\n- keep me\n",
    );

    // Switch pi -> codex via guided setup -> restores saved Codex YAML defaults (deep/high).
    const backCodex = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "1",
      "s",
      "s",
      "s",
    ]);
    assert.match(backCodex, /Harness switched to codex \(Codex\)/);
    const afterCodex = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(afterCodex.agent.env.FIO_PROFILE, WORK);
    assert.equal(afterCodex.agent.model, "deep");
    assert.equal(afterCodex.agent.effort, "high");

    // SQLite failure before publish leaves fio.yaml untouched.
    const beforeDbFail = readFileSync(w.file, "utf8");
    rmSync(dbFile, { force: true });
    rmSync(dbFile + "-wal", { force: true });
    rmSync(dbFile + "-shm", { force: true });
    mkdirSync(dbFile);
    const dbFailOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "2",
      "s",
      "s",
      "s",
    ]);
    assert.match(dbFailOut, /Could not save the current harness defaults/i);
    assert.equal(readFileSync(w.file, "utf8"), beforeDbFail);
  });
});

test("pending gateway token blocks harness switch before validation and creates no secret files", async (t) => {
  await withDir("fio-int-pending-", async (dir) => {
    const w = setupWorld(dir);
    writeFileSync(join(w.home(PERSONAL), "http"), "");
    const credDir = join(w.dataDir, "credentials");

    // 1. Rotating gateway token + switching harness in one edit fails closed.
    const tokenOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "2",
      "1",
      "123:rotated-synthetic-secret",
      "",
      "1",
      "2",
      "s",
      "s",
      "s",
    ]);
    assert.match(tokenOut, /save.*credential.*separately.*before switching/i);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.equal(existsSync(credDir), false);
    assert.deepEqual(w.log("claude"), []);
  });
});

test("pending MCP key blocks harness switch before validation and creates no secret files", async (t) => {
  await withDir("fio-int-pending-", async (dir) => {
    const w = setupWorld(dir);
    writeFileSync(join(w.home(PERSONAL), "http"), "");
    const credDir = join(w.dataDir, "credentials");

    // 2. Adding managed MCP credential + switching harness in one edit fails closed.
    const mcpOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "3",
      "2",
      "synthetic-secret-exec-key",
      "s",
      "1",
      "2",
      "s",
      "s",
      "s",
    ]);
    assert.match(mcpOut, /save.*credential.*separately.*before switching/i);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);
    assert.equal(existsSync(credDir), false);
    assert.deepEqual(w.log("claude"), []);
  });
});

test("separate root saves allow MCP credentials before a harness switch", async (t) => {
  await withDir("fio-int-pending-", async (dir) => {
    const w = setupWorld(dir);
    writeFileSync(join(w.home(PERSONAL), "http"), "");
    const credDir = join(w.dataDir, "credentials");

    // 3. Separate saves work: save MCP credential first, then switch harness.
    await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "3",
      "2",
      "synthetic-secret-exec-key",
      "s",
      "s",
      "s",
      "s",
    ]);
    await runGuided(t, w.file, w.env, ["2", "2", "1", "1", "2", "s", "s", "s"]);
    assert.equal(
      parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
      PERSONAL,
    );
    assert.equal(readdirSync(credDir).length, 1);
  });
});

test("guided setup root save rollback suppresses premature switch output and only logs switch after restart succeeds", async (t) => {
  await withDir("fio-int-q-rollback-", async (dir) => {
    const w = setupWorld(dir);
    let failRestart = true;
    const server = await listenRestart(w.file, w.dataDir, async () => {
      if (failRestart) throw new Error("synthetic reload rejection");
    });
    const prev = process.env;
    process.env = w.env;
    const logs: string[] = [];
    const spy = t.mock.method(console, "log", (line: string) =>
      logs.push(line),
    );
    const makeIo = (answers: string[]) => {
      const queue = [...answers];
      const ask = async (prompt: string, fallback = "") => {
        if (/^(Model|Thinking).*Enter keeps current/i.test(prompt)) return "";
        assert.ok(queue.length, "Missing input for: " + prompt);
        return queue.shift()! || fallback;
      };
      const read = async (prompt: string) => {
        assert.ok(queue.length, "Missing input for: " + prompt);
        return queue.shift()!;
      };
      return { ask, read };
    };
    try {
      const ioFail = makeIo(["2", "2", "1", "1", "2", "s", "s", "s"]);
      await assert.rejects(
        administer(w.file, ioFail.ask, ioFail.read),
        (error) => {
          assert.ok(error instanceof HarnessSwitchError);
          assert.match(error.message, /restored/i);
          return true;
        },
      );
      assert.equal(readFileSync(w.file, "utf8"), w.yaml);
      const rolledBackOut = logs.join("\n");
      assert.doesNotMatch(rolledBackOut, /Harness switched to/i);
      assert.doesNotMatch(rolledBackOut, /Saved\. Backup at/i);

      // Now allow restart to succeed: switch summary and restart confirmation appear.
      logs.length = 0;
      failRestart = false;
      const io = makeIo(["2", "2", "1", "1", "2", "s", "s", "s"]);
      await administer(w.file, io.ask, io.read);
      const okOut = logs.join("\n");
      assert.match(okOut, /Fio restarted\./);
      assert.match(
        okOut,
        /Harness switched to claude personal \(Claude Code\)/,
      );
      assert.equal(
        parse(readFileSync(w.file, "utf8")).bots[0].agent.env.FIO_PROFILE,
        PERSONAL,
      );
    } finally {
      spy.mock.restore();
      process.env = prev;
      server.close();
    }
  });
});

test("custom ACP package runners are rejected in guided setup and prepareSetupSwitch without executing", async (t) => {
  await withDir("fio-int-runner-", async (dir) => {
    const w = setupWorld(dir);
    const fakeBin = join(dir, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(dir, "runner-executed");
    const fakeNpx = join(fakeBin, "npx");
    writeFileSync(fakeNpx, `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`, {
      mode: 0o700,
    });

    // 1. Guided setup rejects package runner in custom harness picker.
    const out = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "c",
      fakeNpx,
      "s",
      "s",
      "s",
    ]);
    assert.match(out, /Package runners are disabled/i);
    assert.equal(existsSync(marker), false);
    assert.equal(readFileSync(w.file, "utf8"), w.yaml);

    // 2. Direct prepareSetupSwitch rejects package runner before spawning.
    const status = inspectConfig(w.yaml, {
      baseDir: dir,
      configFile: w.file,
      env: w.env,
    });
    const before = status.bots[0]!;
    const after = {
      ...before,
      agent: { ...before.agent, command: fakeNpx, args: [], env: {} },
    };
    await assert.rejects(
      prepareSetupSwitch({
        configFile: w.file,
        before,
        after,
        bots: [after],
        dataDir: w.dataDir,
        reservedPaths: status.reservedPaths,
        env: w.env,
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /Package runners are disabled/i);
        return true;
      },
    );
    assert.equal(existsSync(marker), false);
  });
});

test("external executable matching /harnesses/<preset>/... outside dataDir does not collide with managed legacy key", async (t) => {
  await withDir("fio-int-external-", async (dir) => {
    const w = setupWorld(dir);
    writeFileSync(join(w.defaultHome, "auth"), "synthetic");

    // Create an external path outside w.dataDir matching the preset path shape.
    const otherData = join(dir, "other-data");
    const extClaude = installedHarness(otherData, "claude");
    mkdirSync(extClaude.binDir, { recursive: true });
    writeFileSync(
      extClaude.agent.command,
      readFileSync(installedHarness(w.dataDir, "claude").agent.command, "utf8"),
      { mode: 0o700 },
    );
    writeFileSync(
      join(extClaude.binDir, "claude"),
      readFileSync(
        join(installedHarness(w.dataDir, "claude").binDir, "claude"),
        "utf8",
      ),
      { mode: 0o700 },
    );

    const managedLegacy = installedHarness(w.dataDir, "claude").agent;
    const managedNamed = listProfiles(w.dataDir, []).find(
      (p) => p.agent.env.FIO_PROFILE === PERSONAL,
    )!.agent;
    // Managed keys are preserved when scoped to dataDir; external path maps to custom:<hash>.
    assert.equal(harnessKey(managedLegacy, w.dataDir), "default:claude");
    assert.equal(harnessKey(managedNamed, w.dataDir), "profile:" + PERSONAL);
    assert.match(
      harnessKey(
        { command: extClaude.agent.command, args: [], env: {} },
        w.dataDir,
      ),
      /^custom:[0-9a-f]{16}$/,
    );

    // Existing bot uses external path with a custom agent.env key.
    const extDoc = parse(w.yaml);
    extDoc.bots[0].agent.command = extClaude.agent.command;
    extDoc.bots[0].agent.args = [];
    extDoc.bots[0].agent.env = {
      PATH: extClaude.agent.env.PATH,
      ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}",
    };
    writeFileSync(w.file, stringify(extDoc));

    const opts = { configFile: w.file, bot: "test", env: w.env };
    assert.equal(
      currentHarness(opts),
      "Current harness: custom ACP agent (not managed)",
    );
    assert.match(
      describeHarnesses(opts),
      /custom ACP agent \(current, not managed\)/,
    );
    // assertNoCustomAgentEnv must NOT treat external bot's env as managed claude legacy env.
    await assert.rejects(
      prepareSwitch({
        ...opts,
        target: "claude legacy",
        restart: async () => {},
      }),
      /agent\.env/,
    );

    // Without custom env, switching to claude legacy works (not rejected as "Already using").
    extDoc.bots[0].agent.env = {};
    writeFileSync(w.file, stringify(extDoc));

    // Guided setup: selecting claude legacy switches to managed dataDir command (not a no-op).
    const guidedOut = await runGuided(t, w.file, w.env, [
      "2",
      "2",
      "1",
      "1",
      "claude legacy",
      "s",
      "s",
      "s",
    ]);
    assert.match(guidedOut, /1 - Harness\s+custom ACP agent \(not managed\)/);
    assert.match(guidedOut, /Harness switched to claude legacy/i);
    const afterGuided = parse(readFileSync(w.file, "utf8")).bots[0];
    assert.equal(afterGuided.agent.command, managedLegacy.command);

    // Also verify prepareSwitch directly from external path -> claude legacy.
    writeFileSync(w.file, stringify(extDoc));
    const sw = await prepareSwitch({
      ...opts,
      target: "claude legacy",
      restart: async () => {},
    });
    await sw.apply();
    assert.equal(
      parse(readFileSync(w.file, "utf8")).bots[0].agent.command,
      managedLegacy.command,
    );
  });
});

test("prepareSwitch and prepareSetupSwitch enforce retired_bots and configFile overlap checks", async () => {
  await withDir("fio-int-unsafe-paths-", async (dir) => {
    const w = setupWorld(dir);
    const claudePersonal = listProfiles(w.dataDir, []).find(
      (p) => p.agent.env.FIO_PROFILE === PERSONAL,
    )!.agent;

    // 1. retired_bots overlapping <dataDir>/profiles blocks both prepareSwitch and prepareSetupSwitch.
    const retiredProfilesDoc = parse(w.yaml);
    retiredProfilesDoc.retired_bots = [
      { name: "old", paths: [join(w.dataDir, "profiles")] },
    ];
    const retiredProfilesYaml = stringify(retiredProfilesDoc);
    writeFileSync(w.file, retiredProfilesYaml);
    await assert.rejects(
      prepareSwitch({
        configFile: w.file,
        bot: "test",
        env: w.env,
        target: "claude personal",
        restart: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /Managed profiles unavailable/i);
        return true;
      },
    );
    const statusProf = inspectConfig(retiredProfilesYaml, {
      baseDir: dir,
      configFile: w.file,
      env: w.env,
    });
    const afterPersonal = {
      ...statusProf.bots[0]!,
      agent: { ...statusProf.bots[0]!.agent, ...claudePersonal },
    };
    await assert.rejects(
      prepareSetupSwitch({
        configFile: w.file,
        before: statusProf.bots[0]!,
        after: afterPersonal,
        bots: [afterPersonal],
        dataDir: w.dataDir,
        reservedPaths: statusProf.reservedPaths,
        env: w.env,
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /Managed profiles unavailable/i);
        return true;
      },
    );

    // 2. retired_bots overlapping <dataDir>/harnesses blocks managed switches.
    const retiredHarnessDoc = parse(w.yaml);
    retiredHarnessDoc.retired_bots = [
      { name: "old", paths: [join(w.dataDir, "harnesses")] },
    ];
    const retiredHarnessYaml = stringify(retiredHarnessDoc);
    writeFileSync(w.file, retiredHarnessYaml);
    await assert.rejects(
      prepareSwitch({
        configFile: w.file,
        bot: "test",
        env: w.env,
        target: "claude personal",
        restart: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /Unknown harness/i);
        return true;
      },
    );
    const statusHar = inspectConfig(retiredHarnessYaml, {
      baseDir: dir,
      configFile: w.file,
      env: w.env,
    });
    const afterHarPersonal = {
      ...statusHar.bots[0]!,
      agent: { ...statusHar.bots[0]!.agent, ...claudePersonal },
    };
    await assert.rejects(
      prepareSetupSwitch({
        configFile: w.file,
        before: statusHar.bots[0]!,
        after: afterHarPersonal,
        bots: [afterHarPersonal],
        dataDir: w.dataDir,
        reservedPaths: statusHar.reservedPaths,
        env: w.env,
      }),
      HarnessSwitchError,
    );

    // 3. configFile residing inside <dataDir>/harnesses/claude/ blocks switching to claude.
    const nestedConfig = join(w.dataDir, "harnesses", "claude", "fio.yaml");
    writeFileSync(nestedConfig, w.yaml);
    const nestedEnv = { ...w.env, FIO_DATA_DIR: w.dataDir };
    await assert.rejects(
      prepareSwitch({
        configFile: nestedConfig,
        bot: "test",
        env: nestedEnv,
        target: "claude personal",
        restart: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof HarnessSwitchError);
        assert.match(error.message, /Unknown harness/i);
        return true;
      },
    );
    const statusNested = inspectConfig(w.yaml, {
      baseDir: join(w.dataDir, "harnesses", "claude"),
      configFile: nestedConfig,
      env: nestedEnv,
    });
    const afterNested = {
      ...statusNested.bots[0]!,
      agent: { ...statusNested.bots[0]!.agent, ...claudePersonal },
    };
    await assert.rejects(
      prepareSetupSwitch({
        configFile: nestedConfig,
        before: statusNested.bots[0]!,
        after: afterNested,
        bots: [afterNested],
        dataDir: w.dataDir,
        reservedPaths: statusNested.reservedPaths,
        env: nestedEnv,
      }),
      HarnessSwitchError,
    );
  });
});

test("Antigravity switches by tag, discovers and persists an ACP model without using Gemini credentials", async (t) => {
  await withDir("fio-agy-switch-", async (dir) => {
    const w = setupWorld(dir);
    const h = installedHarness(w.dataDir, "agy");
    mkdirSync(h.binDir, { recursive: true });
    const script = readFileSync(
      installedHarness(w.dataDir, "gemini").agent.command,
      "utf8",
    )
      .replace("gemini.jsonl", "agy.jsonl")
      .replace(
        "#!/bin/sh",
        '#!/bin/sh\n[ "$1" = acp ] && [ -z "$GEMINI_API_KEY" ] || exit 1',
      );
    writeFileSync(h.agent.command, script, { mode: 0o700 });
    const index = join(w.dataDir, "profiles/index.json");
    const profiles = JSON.parse(readFileSync(index, "utf8"));
    const id = "55555555-5555-4555-8555-555555555555";
    for (const row of [
      { name: "ag-work", id },
      { name: "ag-home", id: "66666666-6666-4666-8666-666666666666" },
    ]) {
      profiles.push({ ...row, preset: "agy" });
      mkdirSync(w.home(row.id), { mode: 0o700 });
    }
    writeFileSync(index, JSON.stringify(profiles));
    writeFileSync(join(w.home(id), "auth"), "synthetic");
    const out = await runGuided(
      t,
      w.file,
      { ...w.env, GEMINI_API_KEY: "synthetic-secret" },
      ["2", "2", "1", "1", "agy ag-work", "deep", "s", "s", "s"],
    );
    assert.match(out, /Harness switched to agy ag-work/);
    const agent = parse(readFileSync(w.file, "utf8")).bots[0].agent;
    assert.equal(agent.env.HOME, w.home(id));
    assert.equal(agent.env.FIO_PROFILE, id);
    assert.equal(agent.model, "deep");
    assert.deepEqual(agent.args, ["acp"]);
    assert.ok(
      w
        .log("agy")
        .some(
          (l) =>
            l.method === "session/set_config_option" &&
            l.params.value === "deep",
        ),
    );
    assert.deepEqual(w.log("gemini"), []);
  });
});
