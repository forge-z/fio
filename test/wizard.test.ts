import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setupCli } from "./setup-cli.js";
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify, parseDocument, isMap } from "yaml";
import { editBot } from "../src/wizard.js";
import { inspectConfig } from "../src/config.js";
import { listenRestart } from "../src/restart.js";
import { withDir } from "./helpers.js";

const codex = {
  name: "Codex",
  channel: {
    type: "telegram",
    token_env: "CODEX_CHANNEL",
    allowed_user_ids: [99],
  },
  agent: { command: "existing-acp", args: ["--keep"] },
};
function fixture(dir: string, config?: object) {
  const file = join(dir, "fio.yaml");
  const original = "# manter\n" + stringify(config);
  if (config) writeFileSync(file, original);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // No real package manager is reachable, even on a regression.
  writeFileSync(
    join(bin, "npm"),
    '#!/bin/sh\necho called > "' + join(dir, "called") + '"\nexit 1\n',
    { mode: 0o700 },
  );
  function cli(lines: string[]) {
    const result = setupCli(
      dir,
      lines.join("\n") + "\n",
      {
        PATH: bin,
        TZ: "America/Recife",
        CODEX_CHANNEL: "123:synthetic",
        ROTATED: "123:rotation",
      },
      true,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic/);
    return result;
  }
  function run(...lines: string[]) {
    const { stdout, stderr, status } = cli(lines);
    assert.equal(status, 0, stdout + stderr);
    return stdout;
  }
  // Root s publishes, then reports that no running Fio confirmed the restart.
  function save(...lines: string[]) {
    const { stdout, stderr, status } = cli(lines);
    assert.notEqual(status, 0, stdout + stderr);
    assert.match(stderr, /Restart could not be confirmed/);
    return stdout;
  }
  return {
    file,
    run,
    save,
    original,
    read: () => readFileSync(file, "utf8"),
    backups: () =>
      readdirSync(dir).filter((name) => name.startsWith("fio.yaml.bak-")),
  };
}

function installedClaude(dir: string) {
  const bin = join(dir, "harnesses/claude/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "claude-agent-acp"])
    writeFileSync(join(bin, name), "", { mode: 0o700 });
  return bin;
}

const firstClaude = ["1", "1", "2", "work"];
const addClaude = firstClaude;
for (const first of [true, false]) {
  test(
    "English setup root lists all sections and exits without writes, first=" +
      first,
    async () =>
      withDir("fio-root-", async (dir) => {
        const f = fixture(dir, first ? undefined : { bots: [codex] });
        const output = f.run(
          "9",
          "2",
          ...(first ? [] : ["2", "1", "b"]),
          "b",
          "s",
        );
        assert.match(output, /Invalid choice/);
        assert.match(output, /Nothing to save\. Fio was not restarted\./);
        assert.doesNotMatch(output, /^q - /m);
        const root = output.split("Choice:")[0];
        assert.deepEqual(
          root.split("\n").filter((l) => /^\w+ - /.test(l)),
          [
            "1 - Harnesses",
            "2 - Bots",
            "3 - Search & extract",
            "4 - Smart Cron timeouts",
            "5 - Smart Cron corrections",
            "s - Save and restart",
          ],
        );
        assert.match(
          output,
          first
            ? /\nBots\nNo bots yet\.\n1 - New bot\nb - Back without saving\ns - Save and back\n/
            : /\nBots\n {2}• Codex · Telegram\n1 - New bot\n2 - Edit bot\n3 - Delete bot\nb - Back without saving\ns - Save and back\n/,
        );
        if (first) assert.ok(!existsSync(f.file));
        else {
          assert.match(
            output,
            /Bot · Codex\n1 - Harness +custom ACP agent[^\n]*\n2 - Gateway +Telegram · 99\n3 - MCP +None/,
          );
          assert.doesNotMatch(output, /Fallback|1 - Name/);
          assert.equal(f.read(), f.original);
        }
        assert.deepEqual(f.backups(), []);
      }),
  );
}
test("profile installation is explicit and failure leaves the existing config untouched", async () =>
  withDir("fio-install-", async (dir) => {
    const f = fixture(dir, { bots: [codex] });
    // The tag prompt states the immediate effect; /b cancels before any install.
    const cancelled = f.run("1", "1", "2", "/b", "b", "s");
    assert.match(
      cancelled,
      /installs the CLI if needed and saves this account now/,
    );
    assert.ok(!existsSync(join(dir, "called")));
    const result = setupCli(
      dir,
      [...firstClaude, "b", "s", ""].join("\n"),
      { PATH: join(dir, "bin") },
      true,
    );
    assert.match(
      result.stderr + result.stdout,
      /Installation failed\. Account not saved\./,
    );
    assert.ok(existsSync(join(dir, "called")));
    assert.equal(f.read(), f.original);
    assert.ok(!existsSync(join(dir, "profiles/index.json")));
  }));
for (const name of ["0", "b", "s", "q", "B", "Q"]) {
  test(
    "retirement requires exact confirmation even for shortcut name " + name,
    async () =>
      withDir("fio-retire-", async (dir) => {
        const f = fixture(dir, { bots: [{ ...codex, name }] });
        f.run("2", "3", "1", "wrong", "s", "s");
        assert.equal(f.read(), f.original);
        // A staged retirement is discarded by b and applied only by root s.
        f.run("2", "3", "1", name, "b", "s");
        assert.equal(f.read(), f.original);
        f.save("2", "3", "1", name, "s", "s");
        assert.equal(parse(f.read()).retired_bots[0].name, name);
        assert.deepEqual(parse(f.read()).bots, []);
      }),
  );
}
for (const reuse of [false, true])
  test("workspace alias blocks managed Claude reuse=" + reuse, async () => {
    await withDir("fio-overlap-", async (dir) => {
      const prefix = join(dir, "harnesses/claude");
      mkdirSync(prefix, { recursive: true });
      symlinkSync(prefix, join(dir, "alias"));
      const f = fixture(dir, {
        bots: [
          { ...codex, agent: { ...codex.agent, cwd: join(dir, "alias") } },
        ],
      });
      if (reuse) installedClaude(dir);
      const out = f.run(...addClaude, "s", "s");
      assert.ok(!existsSync(join(dir, "called")));
      assert.equal(f.read(), f.original);
      assert.match(out, /Unsafe installation directory/);
    });
  });

for (const kind of ["retired", "memory", "state"])
  for (const reuse of [false, true])
    test(`retained ${kind} blocks Claude reuse=${reuse}`, async () => {
      await withDir("fio-storage-", async (dir) => {
        const prefix = join(dir, "harnesses/claude");
        mkdirSync(prefix, { recursive: true });
        symlinkSync(prefix, join(dir, "alias"));
        if (kind === "state") {
          mkdirSync(join(dir, "bots/Codex"), { recursive: true });
          symlinkSync(prefix, join(dir, "bots/Codex/whatsapp-agent"));
        }
        const f = fixture(dir, {
          bots: [kind === "memory" ? { ...codex, memory_dir: "alias" } : codex],
          retired_bots:
            kind === "retired" ? [{ name: "Old", paths: ["alias"] }] : [],
        });
        if (reuse) installedClaude(dir);
        const out = f.run(...addClaude, "s", "s");
        assert.ok(!existsSync(join(dir, "called")));
        assert.equal(f.read(), f.original);
        assert.match(out, /Unsafe installation directory/);
      });
    });

test("first run cannot install below the config file", async () => {
  await withDir("fio-file-", async (dir) => {
    const f = fixture(dir);
    setupCli(
      dir,
      [...firstClaude, "s", "s", ""].join("\n"),
      { PATH: join(dir, "bin") },
      true,
      f.file,
    );
    assert.ok(!existsSync(f.file));
    assert.ok(!existsSync(join(dir, "called")));
  });
});

test("config destination cannot double as the database", async () => {
  await withDir("fio-db-", async (dir) => {
    fixture(dir);
    const file = join(dir, "fio.sqlite");
    setupCli(
      dir,
      ["1", "local", "3", "7", "acp", "[]", "s", "s", ""].join("\n"),
      { PATH: join(dir, "bin") },
      true,
      dir,
      file,
    );
    assert.ok(!existsSync(file));
  });
});
test("config destination inside a preset cannot be modified by npm", async () => {
  await withDir("fio-npm-", async (dir) => {
    fixture(dir);
    const prefix = join(dir, "harnesses/claude");
    mkdirSync(prefix, { recursive: true });
    const file = join(prefix, "package.json");
    writeFileSync(file, JSON.stringify({ bots: [codex] }));
    setupCli(
      dir,
      [...addClaude, "s", "s", ""].join("\n"),
      { PATH: join(dir, "bin"), CODEX_CHANNEL: "123:synthetic" },
      true,
      dir,
      file,
    );
    assert.ok(!existsSync(join(dir, "called")));
  });
});

async function terminal(
  dir: string,
  answers: string[],
  steps: [string, string][] = [],
) {
  const child = spawn(
    "script",
    [
      "-qec",
      'node --import tsx src/main.ts setup --config "$DIR/fio.yaml"',
      "/dev/null",
    ],
    {
      env: {
        PATH: process.env.PATH,
        DIR: dir,
        FIO_DATA_DIR: dir,
        CODEX_CHANNEL: "123:synthetic",
      },
    },
  );
  let output = "",
    sent = false,
    cursor = 0;
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (steps.length) {
      const [prompt, input] = steps[0];
      const at = output.indexOf(prompt, cursor);
      if (at >= 0) {
        cursor = at + prompt.length;
        steps.shift();
        child.stdin.write(input + "\r");
      }
    } else if (answers.length && !sent && output.includes("Choice: ")) {
      sent = true;
      child.stdin.write(answers.join("\r") + "\r");
    }
  });
  const timer = setTimeout(() => child.kill(), 5500);
  try {
    const code = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(code, 0, output);
    assert.deepEqual(steps, []);
    return output;
  } finally {
    clearTimeout(timer);
  }
}

test(
  "one masked reader spans shared web, gateway and MCP credentials",
  { skip: process.platform !== "linux", timeout: 8000 },
  async () => {
    await withDir("fio-shared-", async (dir) => {
      const f = fixture(dir);
      installedClaude(dir);
      const server = await listenRestart(f.file, dir, () => Promise.resolve());
      let out;
      try {
        out = await terminal(dir, [
          "3",
          "1",
          "context",
          "fake-context",
          "2",
          "exa",
          "fake-exa",
          "s",
          "2",
          "1",
          "1",
          "demo",
          "3",
          "1",
          "567:synthetic",
          "42",
          "2",
          "claude legacy",
          "4",
          "1",
          "fake-composio",
          "2",
          "fake-executor",
          "s",
          "s",
          "s",
          "s",
        ]);
      } finally {
        server.close();
      }
      assert.match(out, /Fio restarted\./);
      assert.doesNotMatch(out, /fake-|synthetic/);
      assert.deepEqual(
        JSON.parse(readFileSync(join(dir, "web.json"), "utf8")),
        {
          search: ["context", "exa"],
          extract: ["context", "exa"],
          keys: { context: "fake-context", exa: "fake-exa" },
        },
      );
      assert.equal(parse(f.read()).bots[0].mcp_servers.length, 2);
      assert.doesNotMatch(f.read(), /fake-|synthetic/);
    });
  },
);
test(
  "after a hidden key the terminal echoes fresh input and cannot recall deleted text",
  { skip: process.platform !== "linux", timeout: 8000 },
  async () => {
    await withDir("fio-inline-", async (dir) => {
      fixture(dir, { bots: [codex] });
      const out = await terminal(
        dir,
        [],
        [
          ["Choice: ", "3"],
          ["Choice: ", "1"],
          ["Choice: ", "exa"],
          ["hidden): ", "fake-deleted\x15fake-key"],
          ["Choice: ", "b"],
          ["Choice: ", "\x19\x15save"],
        ],
      );
      assert.doesNotMatch(out, /fake-key|fake-deleted/);
      assert.match(out, /Choice: .*save/);
      assert.match(out, /Nothing to save\. Fio was not restarted\./);
    });
  },
);

for (const [shortcut, expected, pick] of [
  ["s", "save", "1"],
  ["b", "back", "claude legacy"],
] as const)
  test(
    "bot harness picker keeps Enter/b and the editor ends with " + expected,
    async (t) =>
      withDir("fio-picker-", async (dir) => {
        installedClaude(dir);
        const id = "11111111-2222-3333-4444-555555555555";
        mkdirSync(join(dir, "profiles"));
        const file = join(dir, "profiles/index.json");
        const registry = JSON.stringify([
          { name: "work", preset: "claude", id },
        ]);
        writeFileSync(file, registry);
        const options = {
          baseDir: dir,
          dataDir: dir,
          env: { CODEX_CHANNEL: "123:synthetic" },
        };
        const doc = parseDocument(stringify({ bots: [codex] }));
        const status = inspectConfig(doc.toString(), options);
        const bot = doc.getIn(["bots", 0]);
        assert.ok(isMap(bot));
        bot.delete("agent");
        const lines: string[] = [];
        t.mock.method(console, "log", (line: string) => lines.push(line));
        // s without a harness is refused; b and Enter leave the picker unchanged.
        const answers = ["s", "1", "b", "1", "", "1", pick, shortcut];
        const ask = async () => {
          assert.ok(answers.length, "unexpected prompt");
          return answers.shift()!;
        };
        const result = await editBot({ ask, read: ask }, doc, bot, {
          index: 0,
          saved: status.bots[0],
          status,
          options,
          pending: new Map(),
          taken: () => false,
          requireFresh: () => {},
          draft: { explicitChoices: false },
        });
        assert.equal(result, expected);
        assert.deepEqual(answers, []);
        assert.ok(
          lines.includes(
            "Choose a name, harness, and either a gateway or at least one Team tag before saving.",
          ),
        );
        assert.match(lines.join("\n"), /1 - Harness +Required/);
        assert.match(
          lines.join("\n"),
          /1 - Claude Code · work\nc - Custom installed ACP executable$/m,
        );
        assert.doesNotMatch(lines.join("\n"), /^q - /m);
        assert.equal(
          bot.getIn(["agent", "env", "FIO_PROFILE"]),
          pick === "1" ? id : undefined,
        );
        assert.match(
          String(bot.getIn(["agent", "command"])),
          /claude-agent-acp$/,
        );
        assert.equal(readFileSync(file, "utf8"), registry);
      }),
  );

test("gateway compares against the supplied environment and explains unverified saved tokens", async (t) =>
  withDir("fio-wizard-token-", async (dir) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (line: string) => logs.push(line));
    for (const current of [" 111:saved ", undefined, "malformed"]) {
      logs.length = 0;
      const options = {
        baseDir: dir,
        dataDir: dir,
        env: { CODEX_CHANNEL: current },
      };
      const doc = parseDocument(stringify({ bots: [codex] }));
      const status = inspectConfig(doc.toString(), options);
      const bot = doc.getIn(["bots", 0]);
      assert.ok(isMap(bot));
      const rotation = current?.trim() === "111:saved";
      const answers = ["2", "1", "111:rotation", rotation ? "" : "n", "s"];
      const labels: string[] = [];
      const ask = async (label: string) => {
        labels.push(label);
        assert.ok(answers.length, "unexpected prompt " + label);
        return answers.shift()!;
      };
      assert.equal(
        await editBot({ ask, read: ask }, doc, bot, {
          index: 0,
          saved: status.bots[0],
          status,
          options,
          pending: new Map(),
          taken: () => false,
          requireFresh: () => {},
          draft: { explicitChoices: false },
        }),
        "save",
      );
      assert.deepEqual(answers, []);
      assert.equal(labels.includes("Replace Telegram bot? [y/N]"), !rotation);
      if (!rotation) {
        const output = logs.join("\n");
        assert.match(
          output,
          current ? /current token invalid/ : /current token unavailable/,
        );
        assert.match(
          output,
          /existing chats, memory and schedules stay on this bot/i,
        );
        assert.equal(bot.getIn(["channel", "token_env"]), "CODEX_CHANNEL");
      }
    }
  }));
