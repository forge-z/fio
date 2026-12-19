import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentEnv,
  loadConfig,
  smartCronTimeoutFor,
  storagePaths,
  configPath,
  parseConfig,
  inspectConfig,
} from "../src/config.js";
import { main } from "../src/main.js";
import { withDir } from "./helpers.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const options = { env: {}, baseDir: "/srv/fio" };

test("Smart Cron timeout accepts a bot-wide integer or a per-schedule map", () => {
  const config = (setting: string) =>
    parseConfig(
      `bots: [{ name: Editor, teams: [ops], agent: { command: node }, smart_cron_timeout_minutes: ${setting} }]`,
      options,
    );
  assert.equal(config("30").bots[0].smartCronTimeoutMinutes, 30);
  assert.equal(config("1").bots[0].smartCronTimeoutMinutes, 1);
  assert.equal(config("1440").bots[0].smartCronTimeoutMinutes, 1440);
  assert.deepEqual(config("{7: 30, 11: 45}").bots[0].smartCronTimeoutMinutes, {
    7: 30,
    11: 45,
  });
  assert.deepEqual(
    config("{default: 30, 7: 45}").bots[0].smartCronTimeoutMinutes,
    { default: 30, 7: 45 },
  );
  assert.deepEqual(config("{default: 30}").bots[0].smartCronTimeoutMinutes, {
    default: 30,
  });
  assert.equal(smartCronTimeoutFor(undefined, 7), null);
  assert.equal(smartCronTimeoutFor(30, 7), 30);
  assert.equal(smartCronTimeoutFor({ 7: 45 }, 7), 45);
  assert.equal(smartCronTimeoutFor({ 7: 45 }, 8), null);
  assert.equal(smartCronTimeoutFor({ default: 30, 7: 45 }, 7), 45);
  assert.equal(smartCronTimeoutFor({ default: 30, 7: 45 }, 8), 30);
  for (const invalid of [
    "0",
    "-5",
    "30.5",
    "1441",
    "'30'",
    "null",
    "[]",
    "{0: 30}",
    "{foo: 30}",
    "{default: 0}",
    "{default: 1441}",
    "{default: '30'}",
    "{7: 0}",
    "{7: 30.5}",
    "{7: 1441}",
    "{7: '30'}",
  ])
    assert.throws(() => config(invalid), /smart_cron_timeout_minutes/);
});

test("non-map config keeps the invalid-config diagnostic", () => {
  for (const text of ["", "invalid", "[]"])
    assert.throws(
      () => parseConfig(text, options),
      /Invalid config: the file must be a map/,
    );
});

test("omitted and null channels are equivalent for team bots and do not affect gateway bots", () => {
  const config = parseConfig(
    `bots:
  - name: omitted
    teams: [ops]
    agent: {command: node}
  - name: null-channel
    channel: null
    teams: [ops]
    agent: {command: node}
  - name: wired
    channel: {type: telegram}
    agent: {command: node}
`,
    options,
  );
  assert.deepEqual(
    config.bots.map((bot) => bot.channel),
    [
      undefined,
      undefined,
      {
        type: "telegram",
        tokenEnv: "TELEGRAM_BOT_TOKEN",
        allowedUserIds: [],
        menu: "essential",
      },
    ],
  );
});

test("bots without a gateway channel require at least one team tag", () => {
  for (const yaml of [
    "bots: [{name: orphan, agent: {command: node}}]",
    "bots: [{name: orphan, channel: null, agent: {command: node}}]",
    "bots: [{name: orphan, channel: null, teams: [], agent: {command: node}}]",
  ]) {
    assert.throws(
      () => parseConfig(yaml, options),
      /must configure a gateway channel or at least one team tag/,
    );
  }
});

test("a supplied channel must have a supported type", () => {
  for (const [value, problem] of [
    ["false", /channel .*a map with a type/],
    ["[]", /channel .*a map with a type/],
    ["{}", /channel\.type must be one of/],
    ["{type: unknown}", /channel\.type must be one of/],
  ] as const) {
    assert.throws(
      () =>
        parseConfig(
          `bots: [{name: bot, channel: ${value}, agent: {command: node}}]`,
          options,
        ),
      problem,
    );
  }
});

test("fio.example.yaml parses: a Claude bot on Telegram and a Codex bot on WhatsApp Agent", () => {
  const text = readFileSync(
    new URL("../fio.example.yaml", import.meta.url),
    "utf8",
  );
  const config = parseConfig(text, { env: {}, baseDir: ROOT });
  assert.deepEqual(
    config.bots.map((bot) => [bot.name, bot.channel?.type]),
    [
      ["claude", "telegram"],
      ["codex", "whatsapp_agent"],
    ],
  );
  const [claude, codex] = config.bots;
  assert.match(
    claude!.agent.args.join(" "),
    /@agentclientprotocol\/claude-agent-acp@/,
  );
  assert.match(codex!.agent.args.join(" "), /@agentclientprotocol\/codex-acp@/);
  assert.equal(config.dataDir, `${ROOT}data`);
  assert.equal(claude!.memoryDir, `${ROOT}data/bots/claude/memory`);
  assert.ok(!/\d{6,}:[\w-]{20,}/.test(text), "no literal bot token");
});

test("the example reopens with separate bot storage in a Docker data volume", async () => {
  await withDir("fio-volume-", async (dir) => {
    const file = join(dir, "fio.yaml");
    copyFileSync(join(ROOT, "fio.example.yaml"), file);
    const open = () => loadConfig(file, { FIO_DATA_DIR: dir });
    const paths = () => open().bots.flatMap((bot) => storagePaths(bot, dir));
    const expected = ["claude", "codex"].flatMap((name) =>
      ["workspace", "memory", "whatsapp-agent"].map((leaf) =>
        join(dir, "bots", name, leaf),
      ),
    );
    assert.deepEqual(paths(), expected);
    for (const path of expected) mkdirSync(path, { recursive: true });
    assert.deepEqual(paths(), expected);
  });
});

test("defaults apply and relative paths resolve against the config file", () => {
  const config = parseConfig(
    `bots:\n  - name: one\n    channel:\n      type: telegram\n    agent:\n      command: some-acp\n      cwd: bots/one\n`,
    { env: { FIO_DATA_DIR: "/var/lib/fio" }, baseDir: "/srv/fio" },
  );
  const bot = config.bots[0]!;
  assert.equal(config.dataDir, "/var/lib/fio");
  assert.equal(bot.agent.cwd, "/srv/fio/bots/one");
  assert.deepEqual(bot.agent.args, []);
  assert.equal(bot.agent.idleExitMinutes, 15);
  assert.deepEqual(bot.session, {
    idleRotateHours: 6,
    maxTurns: 40,
    maxContextTokens: 100000,
  });
  assert.equal(bot.approvals.timeoutMinutes, 10);
  assert.equal(bot.progressMessages, false);
  assert.equal(bot.memoryDir, "/var/lib/fio/bots/one/memory");
  assert.ok(bot.channel);
  assert.equal(bot.channel.type, "telegram");
  if (bot.channel.type === "telegram") {
    assert.equal(bot.channel.tokenEnv, "TELEGRAM_BOT_TOKEN");
    assert.deepEqual(bot.channel.allowedUserIds, []);
  }
});

test("secrets are never read from the config file", () => {
  const literalToken = ["123456", "ABCDEF"].join(":");
  assert.throws(
    () =>
      parseConfig(
        `bots:\n  - name: one\n    channel:\n      type: telegram\n      token: "${literalToken}"\n    agent:\n      command: a\n`,
        options,
      ),
    /channel\.token: unknown key.*token_env/,
  );
  assert.throws(
    () =>
      parseConfig(
        `bots:\n  - name: one\n    channel:\n      type: telegram\n    agent:\n      command: a\n      env:\n        ANTHROPIC_API_KEY: literal-value\n`,
        options,
      ),
    /agent\.env\.ANTHROPIC_API_KEY looks like a secret.*\$\{ANTHROPIC_API_KEY\}/,
  );
  const config = parseConfig(
    `bots:\n  - name: one\n    channel:\n      type: telegram\n    agent:\n      command: a\n      env:\n        ANTHROPIC_API_KEY: \${MY_KEY}\n        MODE: fast\n`,
    options,
  );
  assert.deepEqual(config.bots[0]!.agent.env, {
    ANTHROPIC_API_KEY: "${MY_KEY}",
    MODE: "fast",
  });
  const env = agentEnv(config.bots[0]!, config.bots, {
    MY_KEY: "from-env",
    TELEGRAM_BOT_TOKEN: "hidden",
    UNRELATED_SERVICE_SECRET: "not-for-agent",
    PATH: "/bin",
  });
  assert.equal(env.ANTHROPIC_API_KEY, "from-env");
  assert.equal(env.MODE, "fast");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.UNRELATED_SERVICE_SECRET, undefined);
  assert.equal(
    env.TELEGRAM_BOT_TOKEN,
    undefined,
    "channel tokens are not passed to the agent",
  );
});

test("config errors are collected and name the field", () => {
  assert.throws(
    () =>
      parseConfig(
        `bots:\n  - name: a\n    channel:\n      type: smoke\n    agent:\n      command: x\n  - name: a\n    channel:\n      type: telegram\n      allowed_user_ids: [abc]\n    agent: {}\n    sesion: {}\n`,
        options,
      ),
    (error: Error) => {
      assert.match(error.message, /bots\[0\]\.channel\.type must be one of/);
      assert.match(error.message, /bots\[1\]\.name "a" is used twice/);
      assert.match(error.message, /allowed_user_ids must be numeric/);
      assert.match(error.message, /bots\[1\]\.agent\.command is required/);
      assert.match(error.message, /bots\[1\]\.sesion: unknown key/);
      return true;
    },
  );
  assert.throws(() => parseConfig("bots: []\n", options), /at least one bot/);
});

test("the config path comes from --config, then FIO_CONFIG, then ./fio.yaml", () => {
  assert.equal(
    configPath(["--config", "/a.yaml"], { FIO_CONFIG: "/b.yaml" }, "/w"),
    "/a.yaml",
  );
  assert.equal(configPath([], { FIO_CONFIG: "/b.yaml" }, "/w"), "/b.yaml");
  assert.equal(configPath([], {}, "/w"), "/w/fio.yaml");
});

test("an explicit config flag requires a path instead of falling back to FIO_CONFIG", () => {
  for (const args of [["--config"], ["--config", ""]])
    assert.throws(
      () => configPath(args, { FIO_CONFIG: "/b.yaml" }, "/w"),
      /--config requires a path/,
    );
});

test("fio run rejects invalid CLI options before reading config", async () => {
  await assert.rejects(main(["run", "--config"]), /--config.*argument missing/);
  await assert.rejects(
    main(["run", "--config", ""]),
    /--config requires a path/,
  );
  await assert.rejects(
    main(["run", "--unknown"]),
    /Unknown option '--unknown'/,
  );
});

test("cross-bot checks include default token names, rotated Telegram tokens, workspace and memory aliases", () => {
  const first = {
    name: "one",
    channel: { type: "telegram" },
    agent: { command: "agent", cwd: "one" },
  };
  const second = {
    name: "two",
    channel: { type: "telegram", token_env: "OTHER" },
    agent: { command: "agent" },
  };
  for (const [changes, env, expected] of [
    [{ channel: { type: "telegram" } }, {}, /token_env/],
    [{}, { TELEGRAM_BOT_TOKEN: "12345:old", OTHER: "12345:new" }, /token/],
    [{ memory_dir: "./one" }, {}, /workspace/],
    [{ memory_dir: "data/bots/one/memory" }, {}, /memory/],
    [
      { agent: { command: "agent", cwd: "/srv/fio/ignored/../one" } },
      {},
      /workspace/,
    ],
    [
      { channel: { ...second.channel, allowed_user_ids: [0] } },
      {},
      /allowed_user_ids/,
    ],
    [
      { channel: { ...second.channel, menu: "compact" } },
      {},
      /menu must be essential or complete/,
    ],
  ] as const) {
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({ bots: [first, { ...second, ...changes }] }),
          { ...options, env },
        ),
      expected,
    );
  }
});

test("identity and storage conflicts block both bots and leave unrelated bots runnable", () => {
  const bot = (name: string, token_env: string) => ({
    name,
    channel: { type: "telegram", token_env },
    agent: { command: "agent" },
  });
  for (const [first, reason] of [
    [bot("existing", "NEW"), /name/],
    [bot("EXISTING", "NEW"), /name/],
    [bot("new", "OLD"), /token_env/],
    [
      { ...bot("new", "NEW"), memory_dir: "data/bots/existing/workspace/sub" },
      /overlaps/,
    ],
  ] as const) {
    const bots = [first, bot("existing", "OLD"), bot("healthy", "OTHER")];
    const { errors } = inspectConfig(JSON.stringify({ bots }), options);
    assert.match(errors[0].join(), reason);
    assert.match(errors[1].join(), reason);
    assert.deepEqual(errors[2], []);
  }
});

test("empty storage paths do not reserve the config directory against healthy bots", () => {
  const { errors } = inspectConfig(
    `bots:
  - name: broken
    channel: { type: telegram }
    agent: { command: a, cwd: "" }
    memory_dir: ""
  - name: healthy
    channel: { type: telegram, token_env: OTHER }
    agent: { command: b }`,
    options,
  );
  assert.match(errors[0].join(), /agent.cwd/);
  assert.match(errors[0].join(), /memory_dir/);
  assert.deepEqual(errors[1], []);
});

test("a dangling workspace still reserves the bot's memory directory", async () => {
  await withDir("fio-storage-", async (baseDir) => {
    symlinkSync("missing", join(baseDir, "broken"));
    mkdirSync(join(baseDir, "shared"));
    const { errors } = inspectConfig(
      `bots:
  - name: a
    channel: { type: telegram }
    agent: { command: a, cwd: broken }
    memory_dir: shared
  - name: b
    channel: { type: telegram, token_env: OTHER }
    agent: { command: b }
    memory_dir: shared`,
      { baseDir, env: {} },
    );
    assert.match(errors[0].join(), /cannot resolve/);
    assert.match(errors[1].join(), /overlaps/);
  });
});

test("channel token aliases stay out of agent and MCP environments even for disabled bots", () => {
  const env = { OTHER_TOKEN: " abc:def ", COPY: "abc:def" };
  const first = {
    name: "first",
    channel: { type: "telegram" },
    agent: { command: "a", env: { SOME_KEY: "${COPY}" } },
  };
  const second = {
    name: "second",
    enabled: false,
    channel: { type: "whatsapp_agent", token_env: "OTHER_TOKEN" },
    agent: { command: "b" },
  };
  const { bots } = parseConfig(JSON.stringify({ bots: [first, second] }), {
    ...options,
    env,
  });
  assert.equal(agentEnv(bots[0], bots, env).SOME_KEY, undefined);
  const mcp_servers = [
    { name: "notes", command: "mcp", env: { KEY: "${COPY}" } },
  ];
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({ bots: [{ ...first, mcp_servers }, second] }),
        { ...options, env },
      ),
    /channel token/,
  );
});

test("reject numeric timezone offsets and malformed storage paths instead of silently using defaults", () => {
  const bot = {
    name: "b",
    channel: { type: "telegram" },
    agent: { command: "a" },
  };
  for (const [changes, reason] of [
    [{ timezone: "+01:00" }, /timezone/],
    [{ agent: { command: "a", cwd: 123 } }, /cwd/],
    [{ memory_dir: " " }, /memory_dir/],
  ] as const)
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({ bots: [{ ...bot, ...changes }] }),
          options,
        ),
      reason,
    );
});

test("an overlong token variable stays blocked without claiming the default Telegram identity", () => {
  const name = "X".repeat(65);
  const env = { [name]: "synthetic" };
  const { bots, errors } = inspectConfig(
    `bots:
  - name: a
    channel: { type: telegram, token_env: ${name} }
    agent: { command: a }
  - name: b
    channel: { type: telegram }
    agent: { command: b, env: { EXTRA: "\${${name}}" } }`,
    { ...options, env },
  );
  assert.match(errors[0].join(), /token_env/);
  assert.deepEqual(errors[1], []);
  assert.equal(agentEnv(bots[1], bots, env).EXTRA, undefined);
});

test("an invalid channel still reserves its declared token for environment filtering", () => {
  const text = JSON.stringify({
    bots: [
      {
        name: "oops",
        channel: { type: "invalid", token_env: "OTHER_TOKEN" },
        agent: { command: "a" },
      },
      {
        name: "good",
        channel: { type: "telegram" },
        agent: { command: "b", env: { EXTRA: "${OTHER_TOKEN}" } },
      },
    ],
  });
  const env = { OTHER_TOKEN: "placeholder" };
  const { bots, errors } = inspectConfig(text, { ...options, env });
  assert.ok(errors[0].length);
  assert.equal(errors[1].length, 0);
  assert.equal(agentEnv(bots[1], bots, env).EXTRA, undefined);
});

test("relative retired paths reserve storage beside the config and through aliases", async () => {
  await withDir("fio-retired-", async (baseDir) => {
    mkdirSync(join(baseDir, "archive"));
    symlinkSync("archive", join(baseDir, "alias"));
    for (const path of ["archive/old", "alias/old"]) {
      const { errors } = inspectConfig(
        `retired_bots: [{ name: old, paths: [${path}] }]
bots:
  - name: new
    channel: { type: telegram }
    agent: { command: a, cwd: archive/old/sub }`,
        { baseDir, env: {} },
      );
      assert.match(errors[0].join(), /retired/);
    }
  });
});

test("the shared database cannot be used as a directory before startup", async () => {
  await withDir("fio-database-", async (baseDir) => {
    mkdirSync(join(baseDir, "custom"));
    symlinkSync("custom", join(baseDir, "alias"));
    for (const editing of [false, true]) {
      for (const path of ["custom/fio.sqlite", "alias/fio.sqlite/sub"]) {
        for (const [cwd, memory_dir] of [
          [path, "memory"],
          ["work", path],
        ]) {
          const bot = {
            name: "one",
            channel: { type: editing ? "telegram" : "console" },
            agent: { command: "agent", cwd },
            memory_dir,
          };
          const { errors } = inspectConfig(JSON.stringify({ bots: [bot] }), {
            baseDir,
            env: { FIO_DATA_DIR: "custom" },
            editing,
          });
          assert.match(errors[0].join(), /database/);
        }
      }
    }
  });
});

test("a dangling retired workspace still reserves its parent without blocking unrelated bots", async () => {
  await withDir("fio-retired-", async (baseDir) => {
    mkdirSync(join(baseDir, "parent"));
    symlinkSync("missing", join(baseDir, "parent/former"));
    const { errors } = inspectConfig(
      `retired_bots:
  - name: old
    paths: [${join(baseDir, "parent/former")}]
bots:
  - name: healthy
    channel: { type: telegram }
    agent: { command: a, cwd: healthy }
  - name: parent
    channel: { type: telegram, token_env: OTHER }
    agent: { command: b, cwd: parent }`,
      { baseDir, env: {} },
    );
    assert.deepEqual(errors[0], []);
    assert.match(errors[1].join(), /retired/);
  });
});

test("enabled defaults only when omitted", () => {
  const parse = (field: string) =>
    parseConfig(
      `bots:
  - name: one
    channel: { type: telegram }
    agent: { command: a }
    progress_messages: null
    ${field}`,
      options,
    ).bots[0].enabled;
  assert.equal(parse(""), true);
  assert.equal(parse("enabled: false"), false);
  for (const field of ["enabled:", "enabled: null", 'enabled: ""'])
    assert.throws(() => parse(field), /enabled must be true or false/);
});

test("live bots keep workspace, memory and channel state separate at runtime and during edits", async () => {
  await withDir("fio-self-", async (baseDir) => {
    mkdirSync(join(baseDir, "data"));
    symlinkSync("data", join(baseDir, "alias"));
    const state = "alias/bots/one/whatsapp-agent";
    for (const editing of [false, true]) {
      for (const [cwd, memory_dir] of [
        ["work", "work/sub"],
        [state, "memory"],
        ["work", `${state}/sub`],
      ]) {
        const bot = {
          name: "one",
          channel: { type: "whatsapp_agent" },
          agent: { command: "agent", cwd },
          memory_dir,
        };
        const { errors } = inspectConfig(JSON.stringify({ bots: [bot] }), {
          baseDir,
          env: {},
          editing,
        });
        assert.match(errors[0].join(), /overlaps/);
      }
    }
  });
});

test("each blocked MCP reference gets a distinct positional diagnostic", () => {
  const bot = {
    name: "one",
    channel: { type: "telegram", token_env: "PRIVATE" },
    agent: { command: "a" },
    mcp_servers: [
      {
        name: "local",
        command: "a",
        env: { A: "${PRIVATE}${PRIVATE}", B: "${PRIVATE}" },
      },
      {
        name: "remote",
        type: "http",
        url: "https://example.org",
        bearer_env: "PRIVATE",
        headers_env: { First: "PRIVATE", Second: "PRIVATE" },
      },
    ],
  };
  const { errors } = inspectConfig(JSON.stringify({ bots: [bot] }), {
    ...options,
    editing: true,
  });
  assert.equal(new Set(errors[0]).size, 6);
  for (const issue of errors[0]) {
    assert.match(issue, /^bots\[0\]\.mcp_servers\[[01]\].*channel token/);
    assert.doesNotMatch(issue, /PRIVATE/);
  }
});

test("one Telegram bot can run from the config directory with implicit storage", () => {
  const bot = {
    name: "one",
    channel: { type: "telegram" },
    agent: { command: "agent", cwd: "." },
  };
  const text = JSON.stringify({ bots: [bot] });
  assert.doesNotThrow(() => parseConfig(text, options));
  assert.match(
    inspectConfig(text, { ...options, editing: true }).errors[0].join(),
    /overlaps/,
  );
  const explicit = { ...bot, memory_dir: "data/bots/one/memory" };
  assert.throws(
    () => parseConfig(JSON.stringify({ bots: [explicit] }), options),
    /overlaps/,
  );
});

test("console workspaces may contain data but cannot share an exact storage path", () => {
  const parse = (cwd: string, memory_dir?: string) =>
    parseConfig(
      JSON.stringify({
        bots: [
          {
            name: "one",
            channel: { type: "console" },
            agent: { command: "agent", cwd },
            memory_dir,
          },
        ],
      }),
      options,
    );
  assert.doesNotThrow(() => parse("."));
  assert.throws(() => parse("work", "work"), /overlaps/);
  assert.throws(
    () => parse("work", "data/bots/one/whatsapp-agent"),
    /overlaps/,
  );
});
