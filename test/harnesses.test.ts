import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentEnv, botDefaults } from "../src/config.js";
import { harness, PRESETS, profilePaths } from "../src/harnesses.js";

test("npm presets use exact versions and Pi MCP relies only on its local manifest", () => {
  const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
  for (const [id, preset] of Object.entries(PRESETS)) {
    if (id === "agy" || id === "devin" || id === "pimcp") continue;
    assert.ok(preset.packages.length, id);
    for (const pkg of preset.packages)
      assert.match(pkg.slice(pkg.lastIndexOf("@") + 1), exactVersion, pkg);
  }
  const local = new URL("../packages/fio-pi-acp", import.meta.url);
  assert.deepEqual(
    PRESETS.pimcp!.packages.map((pkg) => realpathSync(pkg)),
    [realpathSync(local)],
  );
  const { dependencies } = JSON.parse(
    readFileSync(new URL("fio-pi-acp/package.json", local), "utf8"),
  );
  for (const name of ["@openma/pi-acp", "@earendil-works/pi-coding-agent"])
    assert.match(dependencies[name], exactVersion, name);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio's data-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("OpenCode ACP defaults only external-directory permission and respects overrides", (t) => {
  const dir = fixture(t);
  const bot = botDefaults("open", dir);
  const open = harness(dir, "opencode").agent;
  const pathEnv = { PATH: "/usr/bin" };
  const fallback = '{"external_directory":"allow"}';
  const strict = '{"external_directory":"ask","bash":"ask"}';
  const interactive = { interactive: true };
  bot.agent = { ...bot.agent, ...open, env: { ...open.env } };
  assert.equal(agentEnv(bot, [bot], pathEnv).OPENCODE_PERMISSION, undefined);
  assert.equal(
    agentEnv(bot, [bot], pathEnv, interactive).OPENCODE_PERMISSION,
    fallback,
  );
  assert.equal(
    agentEnv(bot, [bot], { ...pathEnv, OPENCODE_PERMISSION: strict })
      .OPENCODE_PERMISSION,
    strict,
  );
  bot.agent.env.OPENCODE_PERMISSION = "";
  assert.equal(
    agentEnv(bot, [bot], { ...pathEnv, OPENCODE_PERMISSION: strict })
      .OPENCODE_PERMISSION,
    "",
  );
  const profile = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  bot.agent.env = {
    ...profilePaths(dir, "opencode", profile),
    FIO_PROFILE: profile,
    PATH: open.env.PATH,
  };
  assert.equal(
    agentEnv(bot, [bot], pathEnv, interactive).OPENCODE_PERMISSION,
    fallback,
  );
  assert.equal(
    agentEnv(bot, [bot], { ...pathEnv, OPENCODE_PERMISSION: strict })
      .OPENCODE_PERMISSION,
    strict,
  );
  bot.channel = {
    type: "telegram",
    tokenEnv: "BOT_TOKEN",
    allowedUserIds: [],
  };
  assert.equal(
    agentEnv(bot, [bot], {
      ...pathEnv,
      BOT_TOKEN: "not-agent-data",
      OPENCODE_PERMISSION: "not-agent-data",
    }).OPENCODE_PERMISSION,
    undefined,
  );
  for (const agent of [
    { ...open, args: ["auth", "login"] },
    harness(dir, "codex").agent,
  ]) {
    bot.agent = { ...bot.agent, ...agent };
    assert.equal(
      agentEnv(bot, [bot], { ...pathEnv, OPENCODE_PERMISSION: strict })
        .OPENCODE_PERMISSION,
      undefined,
    );
  }
});

test("both the CLI and adapter must be executable files in the harness directory", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "codex");
  assert.equal(h.installed(), false);
  mkdirSync(h.binDir, { recursive: true });
  writeFileSync(h.agent.command, "", { mode: 0o700 });
  assert.equal(h.installed(), false);
  const cli = join(h.binDir, "codex");
  writeFileSync(cli, "", { mode: 0o600 });
  assert.equal(h.installed(), false);
  chmodSync(cli, 0o700);
  assert.equal(h.installed(), true);
  rmSync(h.agent.command);
  mkdirSync(h.agent.command);
  assert.equal(h.installed(), false);
});

test("preset agent and shell login use the same persistent directory", (t) => {
  const dir = fixture(t);
  for (const [id, cmd, args] of [
    ["codex", "codex login --device-auth", []],
    ["claude", "claude auth login", []],
    ["agy", "agy login --no-browser", ["acp"]],
    ["devin", "devin auth login", ["acp"]],
    ["gemini", "gemini", ["--acp"]],
    ["opencode", "opencode auth login", ["acp"]],
    ["copilot", "copilot", ["--acp"]],
    ["pi", "pi", []],
  ] as const) {
    const h = harness(dir, id);
    assert.equal(h.agent.env.PATH, h.binDir + ":${PATH}");
    assert.deepEqual(h.agent.args, args);
    assert.doesNotMatch(h.login(), /unverified/i);
    assert.ok(
      h
        .login()
        .includes(
          "export PATH='" + h.binDir.replaceAll("'", "'\\''") + '\':"$PATH"',
        ),
    );
    assert.ok(
      h
        .login()
        .split("\n")
        .some((s) => s.trim() === cmd),
    );
  }
  assert.throws(() => harness(dir, "constructor"));
});

test("fake npm receives no bot, provider or reserved secrets and incomplete installs fail", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "codex");
  const first = botDefaults("first", dir);
  first.agent.env = { OPENAI_API_KEY: "${OPENAI_API_KEY}" };
  Object.defineProperty(first, "reservedTokenEnvs", { value: ["TERM"] });
  const other = botDefaults("other", dir);
  other.channel = { type: "telegram", tokenEnv: "USER", allowedUserIds: [] };
  const env = {
    PATH: dir,
    TERM: "reserved",
    USER: "channel",
    OPENAI_API_KEY: "provider",
    LANG: "channel",
    LOGNAME: "reserved",
  };
  const npm = join(dir, "npm");
  writeFileSync(npm, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.throws(() => h.install([first, other], env), /installation/i);
  writeFileSync(
    npm,
    `#!/bin/sh
[ -z "$TERM$USER$OPENAI_API_KEY$LANG$LOGNAME" ] || exit 1
[ "$1 $2" = "install --prefix" ] || exit 2
[ "$6" = "--save-exact" ] || exit 3
bin="$3/node_modules/.bin"
/bin/mkdir -p "$bin"
: > "$bin/codex"
: > "$bin/codex-acp"
/bin/chmod +x "$bin/codex" "$bin/codex-acp"
`,
  );
  h.install([first, other], env);
  assert.equal(h.installed(), true);
});

test("managed install rejects enclosing and nested workspaces before mkdir", (t) => {
  const dir = fixture(t),
    h = harness(dir, "claude"),
    bot = botDefaults("other", dir);
  for (const cwd of [join(dir, "harnesses"), join(h.prefix, "nested")]) {
    bot.agent.cwd = cwd;
    assert.throws(() => h.install([bot], {}), /workspace/i);
  }
});
test("managed adapter links must stay inside the preset", (t) => {
  const dir = fixture(t),
    h = harness(dir, "codex");
  mkdirSync(h.binDir, { recursive: true });
  const cli = join(h.binDir, "codex");
  writeFileSync(cli, "", { mode: 0o700 });
  symlinkSync(cli, h.agent.command);
  assert.ok(h.installed());
  rmSync(h.agent.command);
  const outside = join(dir, "outside");
  writeFileSync(outside, "", { mode: 0o700 });
  symlinkSync(outside, h.agent.command);
  assert.equal(h.installed(), false);
});

test("managed PATH rejects expandable data directories before reuse or install", () => {
  const h = harness(join(tmpdir(), "$" + "{EXTRA}", "data"), "claude");
  assert.equal(h.availability([]), "blocked");
  assert.throws(() => h.requireSafe([]), /PATH/);
});

test("native agy install rejects a linked executable and never falls back to npm", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "agy");
  mkdirSync(h.binDir, { recursive: true });
  symlinkSync(join(h.prefix, "other"), h.agent.command);
  assert.equal(h.availability([]), "blocked");
  assert.throws(() => h.install([], { PATH: dir }), /Unsafe/);
});
test("native agy download failure leaves no executable or npm artifacts", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "agy");
  writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.throws(
    () => h.install([], { PATH: dir }, () => true),
    /Installation failed/,
  );
  assert.equal(h.installed(), false);
});

test("native devin install rejects a linked executable and never falls back to npm", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "devin");
  mkdirSync(h.binDir, { recursive: true });
  symlinkSync(join(h.prefix, "other"), h.agent.command);
  assert.equal(h.availability([]), "blocked");
  assert.throws(() => h.install([], { PATH: dir }), /Unsafe/);
});

test("native devin download failure leaves no executable or npm artifacts", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "devin");
  writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.throws(
    () => h.install([], { PATH: dir }, () => true),
    /Installation failed/,
  );
  assert.equal(h.installed(), false);
});
