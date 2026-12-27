import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { Store } from "../src/store.js";
import { agentEnv, inspectConfig, loadConfig } from "../src/config.js";
import {
  harness,
  FAKE_AGENT,
  TSX,
  T0,
  readAgentLog,
  withDir,
} from "./helpers.js";

import { cliArgs } from "./setup-cli.js";

const astra = {
  name: "Astra",
  timezone: "Europe/Lisbon",
  channel: {
    type: "telegram",
    token_env: "ASTRA_TOKEN",
    allowed_user_ids: [42],
  },
  agent: {
    command: "local-acp",
    args: ["--acp"],
    cwd: "./astra",
    model: "deep",
    env: { API_KEY: "${PROVIDER_KEY}" },
  },
  session: { max_turns: 17 },
  mcp_servers: [{ name: "notes", command: "notes-mcp" }],
};

function admin(dir: string, config: object = { bots: [astra] }) {
  const file = join(dir, "fio.yaml");
  const original = "# personal config\n" + stringify(config);
  writeFileSync(file, original);
  const read = () => readFileSync(file, "utf8");
  const backups = () =>
    readdirSync(dir).filter((name) => name.startsWith("fio.yaml.bak-"));
  function cli(command: string, lines: string[], args: string[] = []) {
    const input = join(dir, "input"),
      output = join(dir, "out"),
      errors = join(dir, "err");
    writeFileSync(input, lines.join("\n") + "\n");
    const stdio = [
      openSync(input, "r"),
      openSync(output, "w"),
      openSync(errors, "w"),
    ];
    const result = spawnSync(
      process.execPath,
      [...cliArgs, command, "--config", file, ...args],
      {
        stdio,
        timeout: 8000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: dir,
          TSX_DISABLE_CACHE: "1",
          ASTRA_TOKEN: "111:synthetic-value",
          ALIAS: " 111:synthetic-value ",
          OTHER_BOT: "222:synthetic-value",
          ROTATED_KEY: "111:rotated",
          TELEGRAM_BOT_TOKEN: "333:first",
          // Both references are already blocked before the first rename.
          ROTATED: "333:first",
          NEXT: "333:third",
          ["X".repeat(65)]: "444:old",
          NEW: "444:new",
          LUNA_KEY: "opaque",
          LUNA_ALIAS: " opaque ",
        },
      },
    );
    stdio.forEach((fd) => closeSync(fd));
    assert.ifError(result.error);
    const stdout = readFileSync(output, "utf8"),
      stderr = readFileSync(errors, "utf8");
    assert.doesNotMatch(stdout + stderr + read(), /synthetic-value/);
    return { status: result.status, stdout, stderr };
  }
  return {
    file,
    original,
    read,
    backups,
    cli,
    run: (...lines: string[]) => cli("setup", lines),
  };
}

const add = [
  "add",
  "luna",
  "whatsapp_agent",
  "LUNA_KEY",
  "user:42,user:43",
  "America/New_York",
  "installed-acp",
  "./luna",
];
test("fio setup lists, adds and lists again, retaining Astra and unknown fields with a private atomic backup", async () => {
  await withDir("fio-admin-", async (dir) => {
    const existing = { ...astra, extra: { custom: true } };
    const f = admin(dir, { bots: [existing], metadata: { version: 3 } });
    const inode = statSync(f.file).ino;
    const result = f.run("list", ...add, "list", "quit");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Astra.*telegram[\s\S]*luna.*whatsapp_agent/);
    assert.match(f.read(), /# personal config/);
    const saved = parse(f.read());
    assert.deepEqual(saved.metadata, { version: 3 });
    assert.deepEqual(saved.bots[0], existing);
    assert.deepEqual(saved.bots[1], {
      name: "luna",
      channel: {
        type: "whatsapp_agent",
        token_env: "LUNA_KEY",
        allowed_users: ["user:42", "user:43"],
      },
      timezone: "America/New_York",
      agent: { command: "installed-acp", cwd: "./luna" },
    });
    assert.notEqual(statSync(f.file).ino, inode);
    assert.equal(f.backups().length, 1);
    const backup = join(dir, f.backups()[0]!);
    assert.equal(readFileSync(backup, "utf8"), f.original);
    for (const file of [f.file, backup])
      assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(f.run("list", "quit").stdout, /luna.*whatsapp_agent/);
    assert.equal(f.backups().length, 1);
  });
});

test("admin rejects shared names, token references, resolved token aliases and overlapping storage before backup", async () => {
  await withDir("fio-shared-", async (dir) => {
    mkdirSync(join(dir, "real"));
    symlinkSync("real", join(dir, "alias"));
    const f = admin(dir, {
      bots: [
        {
          ...astra,
          agent: { ...astra.agent, cwd: "real/persona" },
          memory_dir: "facts",
        },
      ],
    });
    for (const [index, value, reason] of [
      [1, "astra", /name/i],
      [3, "ASTRA_TOKEN", /token_env/],
      [3, "ALIAS", /token/],
      [7, "./real/../real/persona", /workspace/],
      [7, "alias/persona", /workspace/],
      [7, "facts/archive", /workspace/],
      [3, "bad:literal", /environment/],
      [2, "console", /telegram/],
      [4, "42", /user:<id>/],
      [5, "Mars/Home", /timezone/],
    ] as const) {
      const result = f.run(...add.with(index, value), "quit");
      assert.match(result.stderr, reason, value);
      assert.equal(f.read(), f.original, value);
      assert.deepEqual(f.backups(), []);
    }
  });
});

test("edit changes only selected fields, duplicate copies settings into fresh storage, disable and enable survive restart", async () => {
  await withDir("fio-edits-", async (dir) => {
    const existing = {
      ...astra,
      memory_dir: "private-notes",
      agent: { ...astra.agent, future: 9 },
      channel: { ...astra.channel, future: "keep" },
    };
    const f = admin(dir, { bots: [existing] });
    const result = f.run(
      "edit",
      "Astra",
      "ROTATED_KEY",
      "17, 18",
      "Asia/Tokyo",
      "duplicate",
      "Astra",
      "nova",
      "NOVA_TOKEN",
      "59",
      "",
      "",
      "disable",
      "Astra",
      "list",
      "quit",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Astra.*disabled/);
    const [source, copy] = parse(f.read()).bots;
    assert.deepEqual(source, {
      ...existing,
      enabled: false,
      timezone: "Asia/Tokyo",
      channel: {
        ...existing.channel,
        token_env: "ROTATED_KEY",
        allowed_user_ids: [17, 18],
      },
    });
    assert.equal(copy.name, "nova");
    assert.deepEqual(copy.session, astra.session);
    assert.deepEqual(copy.mcp_servers, astra.mcp_servers);
    assert.equal(copy.agent.model, "deep");
    assert.equal(copy.agent.cwd, undefined);
    assert.equal(copy.memory_dir, undefined);
    assert.equal(copy.channel.token_env, "NOVA_TOKEN");
    assert.deepEqual(copy.channel.allowed_user_ids, [59]);
    assert.equal(copy.channel.future, undefined);
    assert.equal(copy.timezone, "Asia/Tokyo");
    assert.equal(f.backups().length, 3);
    const again = f.run(
      "list",
      "enable",
      "Astra",
      "edit",
      "nova",
      "",
      "-",
      "",
      "list",
      "quit",
    );
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /Astra.*disabled[\s\S]*Astra.*enabled/);
    assert.deepEqual(parse(f.read()).bots[1].channel.allowed_user_ids, []);
    assert.equal(parse(f.read()).bots[0].enabled, true);
    assert.equal(f.backups().length, 5);
  });
});

test("disabled bots retain storage and token reservations, and invalid edits leave no backup", async () => {
  await withDir("fio-admin-", async (dir) => {
    const f = admin(dir, { bots: [{ ...astra, enabled: false }] });
    assert.match(
      f.run("edit", "Astra", "", "-1", "", "quit").stderr,
      /positive/,
    );
    assert.match(f.run(...add.with(7, "astra"), "quit").stderr, /workspace/);
    assert.match(f.run(...add.with(3, "ALIAS"), "quit").stderr, /token/);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

const rootBot = { ...astra, agent: { ...astra.agent, cwd: "." } };

test("setup can disable and re-enable a root workspace with implicit memory", async () => {
  await withDir("fio-root-", async (dir) => {
    const f = admin(dir, { bots: [rootBot] });
    for (const enabled of [false, true]) {
      const result = f.run(enabled ? "enable" : "disable", "Astra", "quit");
      assert.equal(result.stderr, "");
      assert.deepEqual(parse(f.read()).bots, [{ ...rootBot, enabled }]);
    }
  });
});

test("enabling a root workspace still rejects explicit memory overlap and channel token references", async () => {
  await withDir("fio-root-", async (dir) => {
    const agent = { ...rootBot.agent, env: { API_KEY: "${ASTRA_TOKEN}" } };
    for (const [fields, issue] of [
      [{ memory_dir: "data/bots/Astra/memory" }, /workspace overlaps/],
      [{ agent }, /channel token/],
    ] as const) {
      const bot = { ...rootBot, ...fields, enabled: false };
      const f = admin(dir, { bots: [bot] });
      if ("memory_dir" in fields)
        assert.throws(() => loadConfig(f.file, {}), issue);
      assert.match(f.run("enable", "Astra", "quit").stderr, issue);
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
    }
  });
});

test("removing the sole bot cannot reserve the entire data directory", async () => {
  await withDir("fio-root-", async (dir) => {
    const f = admin(dir, { bots: [rootBot] });
    const result = f.run("remove", "Astra", "Astra", "quit");
    assert.match(result.stderr, /data/i);
    assert.match(result.stderr, /disable|move|change|relocate/i);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
    assert.equal(loadConfig(f.file, {}).bots[0].name, "Astra");
  });
});

test("remove requires the exact name, leaves data intact and reserves identity and canonical directories across restarts", async () => {
  await withDir("fio-retain-", async (dir) => {
    mkdirSync(join(dir, "notes"));
    mkdirSync(join(dir, "persona"));
    symlinkSync("persona", join(dir, "astra"));
    writeFileSync(join(dir, "persona", "AGENTS.md"), "private persona");
    writeFileSync(join(dir, "notes", "MEMORY.md"), "private notes");
    const file = join(dir, "data", "fio.sqlite");
    const store = new Store(file);
    store.startSession("Astra", "42", "stored", 1);
    store.close();
    const f = admin(dir, { bots: [{ ...astra, memory_dir: "notes" }] });
    const cancelled = f.run("remove", "Astra", "yes", "quit");
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.deepEqual(f.backups(), []);
    assert.equal(f.read(), f.original);
    const removed = f.run("remove", "Astra", "Astra", "quit");
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(parse(f.read()).bots, []);
    const saved = f.read();
    assert.match(f.run(...add.with(1, "ASTRA"), "quit").stderr, /retired/);
    for (const dir of [
      "persona",
      "astra",
      "notes",
      "data/bots/Astra/whatsapp-agent",
    ])
      assert.match(f.run(...add.with(7, dir), "quit").stderr, /retired/);
    assert.equal(f.read(), saved);
    assert.equal(f.backups().length, 1);
    assert.equal(f.run(...add, "quit").status, 0);
    assert.equal(loadConfig(f.file, {}).bots[0].name, "luna");
    assert.equal(
      readFileSync(join(dir, "persona", "AGENTS.md"), "utf8"),
      "private persona",
    );
    assert.equal(
      readFileSync(join(dir, "notes", "MEMORY.md"), "utf8"),
      "private notes",
    );
    const reopened = new Store(file);
    try {
      assert.equal(reopened.activeSession("Astra", "42")?.session_id, "stored");
    } finally {
      reopened.close();
    }
  });
});

test("removing a bot keeps its token out of sibling agents and MCP after restart", async () => {
  await withDir("fio-old-key-", async (dir) => {
    const sibling = {
      name: "other",
      channel: { type: "console" },
      agent: {
        command: "local",
        env: {
          EXTRA: "${ASTRA_TOKEN}",
          COPY: "${ALIAS}",
          FILE: "${ASTRA_TOKEN_FILE}",
          MODE: "safe",
        },
      },
    };
    const f = admin(dir, {
      bots: [
        astra,
        sibling,
        {
          ...structuredClone(sibling),
          name: "stdio",
          mcp_servers: [
            {
              name: "notes",
              command: "notes",
              env: { EXTRA: "${ASTRA_TOKEN}" },
            },
          ],
        },
        {
          ...structuredClone(sibling),
          name: "http",
          mcp_servers: [
            {
              name: "notes",
              type: "http",
              url: "https://example.org",
              headers_env: { "X-Key": "ALIAS" },
            },
          ],
        },
      ],
    });
    const result = f.run("remove", "Astra", "Astra", "quit");
    const env = {
      ASTRA_TOKEN: "synthetic",
      ALIAS: " synthetic ",
      ASTRA_TOKEN_FILE: "path",
    };
    const { bots, errors } = inspectConfig(f.read(), { baseDir: dir, env });
    assert.equal(bots.length, 3, result.stderr);
    assert.deepEqual(errors[0], []);
    assert.deepEqual(agentEnv(bots[0], bots, env), { MODE: "safe" });
    assert.match(errors[1].join(), /channel token/);
    assert.match(errors[2].join(), /channel token/);
  });
});

test("editing a token variable keeps the default and each former name blocked across saves", async () => {
  await withDir("fio-rotated-", async (dir) => {
    const f = admin(dir, {
      bots: [
        { ...astra, channel: { type: "telegram" } },
        {
          name: "other",
          channel: { type: "console" },
          agent: {
            command: "local",
            env: { FIRST: "${TELEGRAM_BOT_TOKEN}", SECOND: "${ROTATED}" },
          },
        },
      ],
    });
    for (const name of ["ROTATED", "NEXT"]) {
      const result = f.run("edit", "Astra", name, "", "", "quit");
      assert.equal(
        parse(f.read()).bots[0].channel.token_env,
        name,
        result.stderr,
      );
    }
    const env = { TELEGRAM_BOT_TOKEN: "first", ROTATED: "second" };
    const { bots } = loadConfig(f.file, env);
    assert.deepEqual(agentEnv(bots[1], bots, env), {});
  });
});

test("repairing an overlong token name keeps existing references blocked", async () => {
  await withDir("fio-repair-", async (dir) => {
    const old = "X".repeat(65);
    const f = admin(dir, {
      bots: [
        { ...astra, channel: { ...astra.channel, token_env: old } },
        {
          name: "other",
          channel: { type: "console" },
          agent: { command: "local", env: { EXTRA: "${" + old + "}" } },
        },
      ],
    });
    const result = f.run("edit", "Astra", "NEW", "", "", "quit");
    const env = { [old]: "synthetic" };
    const { bots } = loadConfig(f.file, env);
    assert.equal(bots[0].channel?.tokenEnv, "NEW", result.stderr);
    assert.deepEqual(agentEnv(bots[1], bots, env), {});
  });
});

test("setup refuses a bot name with only an orphaned Telegram offset", async () => {
  await withDir("fio-offset-", async (dir) => {
    const f = admin(dir);
    const store = new Store(join(dir, "data", "fio.sqlite"));
    store.setKv("telegram:offset:lost", "123");
    store.close();
    const result = f.run(
      "add",
      "lost",
      "telegram",
      "LOST_KEY",
      "42",
      "UTC",
      "local-acp",
      "",
      "quit",
    );
    assert.match(result.stderr, /history/);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("adding a bot refuses orphaned SQLite history and populated workspaces", async () => {
  await withDir("fio-orphan-", async (dir) => {
    const f = admin(dir);
    const store = new Store(join(dir, "data", "fio.sqlite"));
    store.enqueue("lost", "42", "old delivery", undefined, 0);
    store.close();
    mkdirSync(join(dir, "old"));
    writeFileSync(join(dir, "old", "AGENTS.md"), "private");
    assert.match(f.run(...add.with(1, "lost"), "quit").stderr, /history/);
    assert.match(f.run(...add.with(7, "old"), "quit").stderr, /workspace/i);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("fio run starts healthy siblings around invalid, disabled, missing-token and failing bots", async () => {
  await withDir("fio-run-", async (dir) => {
    const local = {
      channel: { type: "console" },
      agent: { command: "unused" },
    };
    writeFileSync(join(dir, "blocked"), "file");
    const f = admin(dir, {
      bots: [
        { ...local, name: "before" },
        {
          ...local,
          name: "broken",
          agent: { command: "unused", cwd: "blocked" },
        },
        { ...local, name: "invalid", timezone: "Bogus/Zone" },
        { ...local, name: "off", enabled: false },
        {
          name: "missing",
          channel: { type: "whatsapp_agent", token_env: "MISSING" },
          agent: { command: "unused" },
        },
        { ...local, name: "after" },
      ],
    });
    const result = f.cli("run", []);
    assert.equal(result.status, 0, result.stderr);
    for (const name of ["before", "after"]) {
      assert.ok(result.stdout.includes(`[${name}] started`), result.stdout);
      assert.ok(existsSync(join(dir, "data", "bots", name, "workspace")));
    }
    for (const name of ["broken", "invalid", "off", "missing"])
      assert.ok(!result.stdout.includes(`[${name}] started`));
    assert.match(result.stderr, /invalid.*timezone/i);
    assert.match(result.stderr, /broken.*fail/i);
    assert.match(result.stderr, /missing.*MISSING/);
    for (const name of ["invalid", "off", "missing"])
      assert.equal(existsSync(join(dir, "data", "bots", name)), false);
    assert.equal(f.cli("chat", [], ["--bot", "after"]).status, 0);
    assert.notEqual(f.cli("chat", [], ["--bot", "off"]).status, 0);
    assert.equal(f.read(), f.original);
  });
});

test("no runnable bot fails without starting disabled channels", async () => {
  await withDir("fio-disabled-", async (dir) => {
    const f = admin(dir, {
      bots: [
        {
          name: "off",
          enabled: false,
          channel: { type: "console" },
          agent: { command: "unused" },
        },
      ],
    });
    const result = f.cli("run", []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no .*bot/i);
    assert.equal(existsSync(join(dir, "data", "bots", "off")), false);
    assert.equal(existsSync(join(dir, "data", "fio.sqlite")), false);
  });
});

test("two bots keep independent sessions, schedules and memory in the same Telegram chat across restart", async () => {
  await withDir("fio-shared-chat-", async (dir) => {
    const f = admin(dir, {
      bots: [
        {
          ...astra,
          agent: {
            command: process.execPath,
            args: ["--import", TSX, FAKE_AGENT],
            cwd: "./astra",
            env: { FAKE_AGENT_LOG: "agent.jsonl", FAKE_AGENT_STATE: "state" },
          },
        },
      ],
    });
    const before = loadConfig(f.file, {}).bots[0];
    const result = f.run(
      "duplicate",
      "Astra",
      "nova",
      "NOVA_TOKEN",
      "42",
      "",
      "",
      "quit",
    );
    assert.equal(result.status, 0, result.stderr);
    const sessions = new Map<string, string>();
    for (const restart of [false, true]) {
      const config = loadConfig(f.file, {});
      assert.deepEqual(config.bots[0], before);
      assert.equal(config.bots.length, 2);
      const store = new Store(join(config.dataDir, "fio.sqlite"));
      const clock = { now: T0 };
      const pair = await Promise.all(
        config.bots.map((bot) => harness(dir, bot, { store, clock })),
      );
      try {
        for (const [index, h] of pair.entries()) {
          const bot = config.bots[index];
          const other = config.bots[1 - index].name;
          if (!restart) {
            await h.channel.push(
              `/remember durable prefers ${bot.name}`,
              "42",
              "m",
            );
            await h.channel.push(`/crons once 1 remind ${bot.name}`, "42", "c");
          }
          await h.channel.push(bot.name, "42", restart ? "second" : "first");
          await h.relay.idle();
          assert.ok(
            h.channel
              .texts()
              .includes(`reply ${restart ? 2 : 1} to: ${bot.name}`),
            h.channel.texts().join("\n"),
          );
          const id = store.activeSession(bot.name, "42")!.session_id;
          if (!restart) sessions.set(bot.name, id);
          else {
            assert.equal(id, sessions.get(bot.name));
            const load = readAgentLog(bot.agent.cwd).find(
              (call) => call.method === "session/load",
            );
            assert.equal(load?.params.sessionId, id);
            const memory = readFileSync(
              join(bot.memoryDir, "MEMORY.md"),
              "utf8",
            );
            assert.ok(memory.includes(bot.name));
            assert.ok(!memory.includes(other));
            clock.now = T0 + 60000;
            await h.relay.tick();
            assert.ok(h.channel.texts().includes("remind " + bot.name));
            assert.ok(!h.channel.texts().includes("remind " + other));
          }
        }
        assert.notEqual(sessions.get("Astra"), sessions.get("nova"));
      } finally {
        await Promise.all(pair.map((h) => h.close()));
        store.close();
      }
    }
  });
});

test("removing a bot preserves a later sibling with an existing timezone error", async () => {
  await withDir("fio-shift-", async (dir) => {
    const sibling = {
      name: "bad",
      timezone: "Invalid/Zone",
      channel: { type: "telegram", token_env: "OTHER" },
      agent: { command: "local" },
    };
    const f = admin(dir, { bots: [astra, sibling] });
    const result = f.run("remove", "Astra", "Astra", "quit");
    const saved = parse(f.read());
    assert.deepEqual(saved.bots, [sibling], result.stderr);
    assert.equal(saved.retired_bots[0].name, "Astra");
  });
});

test("setup can disable, then remove an invalid sibling without blocking a healthy bot or accepting a bad edit", async () => {
  await withDir("fio-invalid-admin-", async (dir) => {
    const f = admin(dir, {
      bots: [
        astra,
        {
          name: "bad",
          timezone: "Invalid/Zone",
          channel: { type: "telegram", token_env: "OTHER" },
          agent: { command: "local" },
        },
      ],
    });
    const disabled = f.run("disable", "bad", "quit");
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(parse(f.read()).bots[1].enabled, false);
    const before = f.read();
    assert.match(
      f.run("edit", "Astra", "", "", "No/Zone", "quit").stderr,
      /timezone/,
    );
    assert.equal(f.read(), before);
    const removed = f.run("remove", "bad", "bad", "quit");
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(parse(f.read()).bots, [astra]);
  });
});

test("the menu recovers from invalid input and cancellation without publishing partial changes", async () => {
  await withDir("fio-retry-", async (dir) => {
    const f = admin(dir);
    const result = f.run(
      "add",
      "bad",
      "telegram",
      "bad:literal",
      "list",
      ...add,
      "quit",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /environment/);
    assert.doesNotMatch(
      result.stdout + result.stderr + f.read(),
      /bad:literal/,
    );
    assert.equal(f.backups().length, 1);
    assert.deepEqual(
      loadConfig(f.file, {}).bots.map((b) => b.name),
      ["Astra", "luna"],
    );
    const original = f.read();
    assert.notEqual(f.run("edit", "luna", "LUNA_CHANGED").status, 0);
    assert.equal(f.read(), original);
  });
});

test("admin preserves storage boundaries even for invalid and legacy console entries", async () => {
  await withDir("fio-boundaries-", async (dir) => {
    const f = admin(dir, {
      bots: [
        { ...astra, timezone: "Bad/Timezone" },
        {
          name: "local",
          channel: { type: "console" },
          agent: { command: "local", cwd: "console" },
        },
      ],
    });
    for (const path of ["astra", "console/subdir"]) {
      assert.match(f.run(...add.with(7, path), "quit").stderr, /workspace/);
      assert.equal(f.read(), f.original);
    }
  });
});

test("listing shows safe configuration details and a no-op edit makes no backup", async () => {
  await withDir("fio-noop-", async (dir) => {
    const f = admin(dir);
    const result = f.run("list", "edit", "Astra", "", "", "", "quit");
    assert.match(
      result.stdout,
      /Astra.*telegram.*ASTRA_TOKEN.*Europe\/Lisbon.*astra/,
    );
    assert.deepEqual(f.backups(), []);
    assert.equal(f.read(), f.original);
  });
});

test("WhatsApp edits preserve advanced settings and the parsed Astra config after adding a bot", async () => {
  await withDir("fio-wa-admin-", async (dir) => {
    const f = admin(dir);
    const before = loadConfig(f.file, {}).bots[0];
    assert.equal(f.run(...add, "quit").status, 0);
    assert.deepEqual(loadConfig(f.file, {}).bots[0], before);
    const config = parse(f.read());
    config.bots[1].channel.read_receipts = false;
    writeFileSync(f.file, stringify(config));
    const result = f.run(
      "edit",
      "luna",
      "NEXT_KEY",
      "user:7",
      "Europe/Paris",
      "quit",
    );
    assert.equal(result.status, 0, result.stderr);
    const updated = loadConfig(f.file, {}).bots;
    assert.deepEqual(updated[0], before);
    assert.equal(updated[1].timezone, "Europe/Paris");
    const channel = updated[1].channel;
    assert.ok(channel);
    assert.equal(channel.type, "whatsapp_agent");
    assert.equal(channel.readReceipts, false);
    assert.deepEqual(channel.allowedUsers, ["user:7"]);
    assert.equal(channel.tokenEnv, "NEXT_KEY");
  });
});

for (const [location, env] of [
  ["separate entries", { OLD: "${ASTRA_TOKEN}", API_KEY: "${PROVIDER_KEY}" }],
  ["one entry", { COMBINED: "${ASTRA_TOKEN}:${PROVIDER_KEY}" }],
] as const) {
  test(`a preexisting blocked reference cannot hide a new conflict in ${location}`, async () => {
    await withDir("fio-admin-", async (dir) => {
      const f = admin(dir, {
        bots: [{ ...astra, agent: { ...astra.agent, env } }],
      });
      const result = f.run(...add.with(3, "PROVIDER_KEY"), "quit");
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
      assert.match(result.stderr, /channel token/);
      assert.equal(f.run(...add, "quit").stderr, "");
      assert.equal(parse(f.read()).bots.length, 2);
    });
  });
}

test("adding a bot cannot take an existing agent key or place its workspace inside its memory", async () => {
  await withDir("fio-fresh-", async (dir) => {
    const f = admin(dir);
    assert.match(
      f.run(...add.with(3, "PROVIDER_KEY"), "quit").stderr,
      /agent.env/,
    );
    assert.match(
      f.run(...add.with(7, "data/bots/luna/memory/workspace"), "quit").stderr,
      /memory/,
    );
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("the editor refuses linked YAML edits and never publishes over a locked file", async () => {
  await withDir("fio-links-", async (dir) => {
    const f = admin(dir);
    const linked =
      "bots:\n  - name: a\n    channel: {type: telegram}\n    agent: &agent {command: acp}\n  - name: b\n    channel: {type: whatsapp_agent}\n    agent: *agent\n";
    writeFileSync(f.file, linked);
    assert.match(f.run("disable", "a", "quit").stderr, /aliases/);
    assert.equal(f.read(), linked);
    writeFileSync(f.file, f.original);
    mkdirSync(f.file + ".lock");
    assert.notEqual(f.run("disable", "Astra", "quit").status, 0);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("WhatsApp duplicates inherit only known channel and attachment settings", async () => {
  await withDir("fio-wa-copy-", async (dir) => {
    const channel = {
      type: "whatsapp_agent",
      token_env: "FIRST",
      read_receipts: false,
      future: "original",
      attachment_urls: { max_mb: 5, custom: "original" },
    };
    const f = admin(dir, { bots: [{ ...astra, channel }] });
    const result = f.run(
      "duplicate",
      "Astra",
      "nova",
      "SECOND",
      "user:7",
      "",
      "",
      "quit",
    );
    const [source, copy] = parse(f.read()).bots;
    assert.deepEqual(source.channel, channel);
    assert.deepEqual(
      copy?.channel,
      {
        type: "whatsapp_agent",
        token_env: "SECOND",
        allowed_users: ["user:7"],
        read_receipts: false,
        attachment_urls: { max_mb: 5 },
      },
      result.stderr,
    );
  });
});

for (const key of ["token", "client_secret"])
  test(`duplication cannot propagate a literal channel ${key} from malformed YAML`, async () => {
    await withDir("fio-inline-", async (dir) => {
      const f = admin(dir, {
        bots: [
          {
            ...astra,
            channel: { ...astra.channel, [key]: "unsafe-inline-value" },
          },
        ],
      });
      const result = f.run(
        "duplicate",
        "Astra",
        "nova",
        "NEXT_KEY",
        "42",
        "",
        "",
        "quit",
      );
      assert.doesNotMatch(result.stdout + result.stderr, /unsafe-inline-value/);
      assert.deepEqual(f.backups(), []);
      assert.equal(f.read(), f.original);
    });
  });

for (const token of ["OTHER_BOT", "UNSET_KEY", "LUNA_KEY"]) {
  test(`Telegram edit refuses a different or unverifiable identity via ${token}`, async () => {
    await withDir("fio-identity-", async (dir) => {
      const f = admin(dir);
      const result = f.run("edit", "Astra", token, "", "", "quit");
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
      assert.match(result.stderr, /identity|same bot/i);
    });
  });
}

test("an existing blocked MCP reference cannot mask a new conflict in the same value", async () => {
  await withDir("fio-mcp-edit-", async (dir) => {
    const f = admin(dir, {
      bots: [
        astra,
        {
          name: "other",
          channel: { type: "console" },
          agent: { command: "local" },
          mcp_servers: [
            {
              name: "notes",
              command: "notes",
              env: { EXTRA: "${ASTRA_TOKEN}:${ROTATED_KEY}" },
            },
          ],
        },
      ],
    });
    const result = f.run("edit", "Astra", "ROTATED_KEY", "", "", "quit");
    assert.match(result.stderr, /mcp_servers/);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("setup selects the listed bot name without rewriting the YAML name", async () => {
  await withDir("fio-name-", async (dir) => {
    const f = admin(dir, { bots: [{ ...astra, name: " Astra " }] });
    const result = f.run("list", "disable", "Astra", "quit");
    assert.match(result.stdout, /Astra telegram/);
    assert.deepEqual(parse(f.read()).bots[0], {
      ...astra,
      name: " Astra ",
      enabled: false,
    });
  });
});

const luna = {
  name: "luna",
  channel: {
    type: "whatsapp_agent",
    token_env: "LUNA_KEY",
    allowed_users: ["user:42"],
  },
  agent: { command: "local" },
};

test("separator-only WhatsApp edits cannot clear the allowlist without a saved owner", async () => {
  await withDir("fio-allowlist-", async (dir) => {
    const f = admin(dir, { bots: [luna] });
    const result = f.run("edit", "luna", "", ", ,", "", "quit");
    assert.match(result.stderr, /allowlist|WhatsApp|user:/i);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
  });
});

test("WhatsApp token edits with history require a resolved alias of the same key", async () => {
  await withDir("fio-key-", async (dir) => {
    const f = admin(dir, { bots: [luna] });
    const data = join(dir, "data/bots/luna");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "history"), "private");
    for (const token of ["OTHER_BOT", "UNSET_KEY"]) {
      const result = f.run("edit", "luna", token, "", "", "quit");
      assert.match(result.stderr, /fresh/);
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
    }
    f.run("edit", "luna", "LUNA_ALIAS", "", "", "quit");
    assert.equal(parse(f.read()).bots[0].channel.token_env, "LUNA_ALIAS");
    assert.equal(readFileSync(join(data, "history"), "utf8"), "private");
  });
});

const cursor = {
  version: 1,
  key: createHash("sha256").update("opaque").digest("hex").slice(0, 16),
  startedAt: T0,
  offset: 1,
  seen: [],
};

test("clearing malformed WhatsApp users cannot restore a saved owner", async () => {
  await withDir("fio-owner-", async (dir) => {
    const folder = join(dir, "data/bots/luna/whatsapp-agent");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "state.json");
    const state = JSON.stringify({ ...cursor, owner: "user:888" });
    writeFileSync(file, state);
    for (const allowed_users of ["user:42", ["invalid"]]) {
      const f = admin(dir, {
        bots: [{ ...luna, channel: { ...luna.channel, allowed_users } }],
      });
      const result = f.run("edit", "luna", "", "-", "", "quit");
      assert.match(result.stderr, /saved WhatsApp owner/);
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
      assert.equal(readFileSync(file, "utf8"), state);
    }
  });
});

test("clearing WhatsApp users refuses a saved owner or unreadable state without mutating data", async () => {
  await withDir("fio-owner-", async (dir) => {
    const f = admin(dir, { bots: [luna] });
    const folder = join(dir, "data/bots/luna/whatsapp-agent");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "state.json");
    for (const state of [
      JSON.stringify({ ...cursor, owner: "user:888" }),
      "{",
    ]) {
      writeFileSync(file, state);
      const result = f.run("edit", "luna", "", "-", "", "quit");
      assert.match(result.stderr, /WhatsApp/);
      assert.doesNotMatch(result.stdout + result.stderr, /user:888|opaque/);
      assert.equal(readFileSync(file, "utf8"), state);
      assert.equal(f.read(), f.original);
      assert.deepEqual(f.backups(), []);
    }
    writeFileSync(file, JSON.stringify(cursor));
    f.run("edit", "luna", "", "-", "", "quit");
    assert.deepEqual(parse(f.read()).bots[0].channel.allowed_users, []);
    assert.equal(readFileSync(file, "utf8"), JSON.stringify(cursor));
  });
});

test("WhatsApp token edits protect SQLite outbox history even without bot files", async () => {
  await withDir("fio-outbox-key-", async (dir) => {
    const f = admin(dir, { bots: [luna] });
    const file = join(dir, "data", "fio.sqlite");
    const store = new Store(file);
    store.enqueue("luna", "user:42", "old delivery", undefined, 0);
    store.close();
    const before = readFileSync(file);
    assert.equal(existsSync(join(dir, "data/bots")), false);
    const result = f.run("edit", "luna", "UNSET_KEY", "", "", "quit");
    assert.match(result.stderr, /history/);
    assert.equal(f.read(), f.original);
    assert.deepEqual(f.backups(), []);
    assert.deepEqual(readFileSync(file), before);
  });
});
