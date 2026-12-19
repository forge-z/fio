import { setupCli } from "./setup-cli.js";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { TSX } from "./helpers.js";

function withSetup(
  fn: (
    file: string,
    run: (input: string, path?: string) => ReturnType<typeof setupCli>,
  ) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "fio-setup-"));
  const file = join(dir, "fio.yaml");
  try {
    fn(file, (input, path) =>
      setupCli(dir, input, {
        PATH: path ?? process.env.PATH,
        TELEGRAM_BOT_TOKEN: ["test", "value"].join("-"),
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("piped setup resolves relative FIO_DATA_DIR beside a nested config", () =>
  withSetup((file) => {
    const cwd = dirname(file);
    const nested = join(cwd, "nested");
    const configFile = join(nested, "fio.yaml");
    mkdirSync(nested);
    const env = { ...process.env, FIO_DATA_DIR: "state" };
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        TSX,
        resolve("src/main.ts"),
        "setup",
        "--config",
        configFile,
      ],
      { cwd, env, input: "custom\n/bin/true\n[]\nconsole\n", encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const config = loadConfig(configFile, env);
    assert.equal(config.dataDir, join(nested, "state"));
    assert.equal(config.bots[0]!.agent.cwd, join(config.dataDir, "workspace"));
    assert.equal(existsSync(config.bots[0]!.agent.cwd), true);
    assert.equal(existsSync(join(cwd, "state")), false);
  }));

test("setup creates usable ACP config without downloading or saving channel secrets", () =>
  withSetup((file, run) => {
    const prefix = join(
      dirname(file),
      "harnesses",
      "codex",
      "node_modules",
      ".bin",
    );
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, "codex-acp"), "", { mode: 0o700 });
    const result = run("codex\ny\ntelegram\n1234, 5678\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /codex login --device-auth/);
    const bot = loadConfig(file).bots[0]!;
    assert.match(
      bot.agent.command,
      /harnesses\/codex\/node_modules\/\.bin\/codex-acp$/,
    );
    assert.deepEqual(bot.channel, {
      type: "telegram",
      tokenEnv: "TELEGRAM_BOT_TOKEN",
      allowedUserIds: [1234, 5678],
      menu: "essential",
    });
    assert.doesNotMatch(readFileSync(file, "utf8"), /test-value/);
    const before = readFileSync(file, "utf8");
    const again = run("claude\nn\nconsole\n");
    assert.notEqual(again.status, 0);
    assert.equal(readFileSync(file, "utf8"), before);
  }));

test("setup accepts an installed ACP command with structured arguments", () =>
  withSetup((file, run) => {
    const result = run(
      'custom\n/opt/my agent\n["--acp","with spaces"]\nconsole\n',
    );
    assert.equal(result.status, 0, result.stderr);
    const bot = loadConfig(file).bots[0]!;
    assert.equal(bot.agent.command, "/opt/my agent");
    assert.deepEqual(bot.agent.args, ["--acp", "with spaces"]);
  }));

test(
  "the installer gets no Telegram token and failed installation preserves an empty config",
  { skip: process.platform === "win32" },
  () =>
    withSetup((file, run) => {
      const bin = join(dirname(file), "fake-bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "npm"),
        `#!/bin/sh
if [ -n "$TELEGRAM_BOT_TOKEN" ]; then echo exposed >&2; fi
exit 3
`,
        { mode: 0o700 },
      );
      const result = run(
        "codex\ny\ntelegram\n1234\n",
        bin + ":" + process.env.PATH,
      );
      assert.doesNotMatch(
        result.stderr,
        /exposed/,
        "installer must not see the Telegram token",
      );
      assert.match(result.stderr, /Installation failed/);
      assert.equal(existsSync(file), false);
    }),
);

test("refusing installation does not activate a missing ACP executable", () =>
  withSetup((file, run) => {
    const result = run("codex\nn\nconsole\n");
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(file), false);
  }));

test("piped Pi setup keeps its CLI sign-in hint", () =>
  withSetup((file, run) => {
    const bin = join(dirname(file), "harnesses/pimcp/node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["fio-pi-acp", "pi"])
      writeFileSync(join(bin, name), "", { mode: 0o700 });
    const result = run("pimcp\ny\nconsole\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /pi \(use \/login in the CLI and select a provider\)/,
    );
    assert.match(readFileSync(file, "utf8"), /--pi-package-dir/);
  }));

test("piped setup no longer offers the pi-acp Pi adapter for new installs", () =>
  withSetup((file, run) => {
    const bin = join(dirname(file), "harnesses/pi/node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pi-acp"), "", { mode: 0o700 });
    const result = run("pi\ny\nconsole\n");
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /\bpi\b/);
    assert.match(
      result.stderr,
      /Unknown harness\. Choose a preset or custom\./,
    );
    assert.equal(existsSync(file), false);
  }));

test("piped setup hides gemini from the prompt and rejects typed gemini", () =>
  withSetup((file, run) => {
    const bin = join(dirname(file), "harnesses/gemini/node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gemini"), "", { mode: 0o700 });
    const result = run("gemini\ny\nconsole\n");
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /\bgemini\b/i);
    assert.match(
      result.stderr,
      /Unknown harness\. Choose a preset or custom\./,
    );
    assert.equal(existsSync(file), false);
  }));
