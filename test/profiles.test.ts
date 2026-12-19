import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentEnv, botDefaults, inspectConfig } from "../src/config.js";
import { harness } from "../src/harnesses.js";
import {
  listProfiles,
  resolveProfile,
  harnessDraft,
  profileMenu,
  isolateProfileEnv,
} from "../src/profiles.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-profile-"));
  const home = join(dir, "default-home");
  mkdirSync(home, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });
  const h = harness(dir, "claude");
  mkdirSync(h.binDir, { recursive: true });
  for (const path of [h.agent.command, join(h.binDir, "claude")])
    writeFileSync(path, "", { mode: 0o700 });
  const status = inspectConfig(
    "bots: [{name: bot, channel: {type: console}, agent: {command: example}}]",
    { baseDir: dir, dataDir: dir, env: {} },
  );
  const prompts: [string, string | undefined][] = [];
  const run = async (...inputs: string[]) => {
    const edit = harnessDraft(status);
    const result = await profileMenu(
      {
        async ask(label, fallback) {
          prompts.push([label, fallback]);
          assert.ok(inputs.length);
          return inputs.shift()!;
        },
      },
      status,
      edit,
    );
    if (result === "save") edit.commit();
    return result;
  };
  return {
    dir,
    prompts,
    run,
    list: () => listProfiles(dir, status.bots),
    status,
    bot: status.bots[0],
  };
}

test("Claude accounts share only binaries and require independent login", async (t) => {
  const { dir, run, list, bot } = fixture(t);
  assert.equal(await run("1", "2", "work", "b"), "back");
  assert.ok(existsSync(join(dir, "profiles")));
  assert.equal(await run("s"), "save");
  const first = list()[0];
  assert.equal(first.name, "work");
  writeFileSync(join(first.agent.env.HOME, "auth"), "synthetic");
  assert.equal(await run("2", "1", "personal", "s"), "save");
  const second = list()[1];
  assert.equal(second.name, "personal");
  assert.equal(first.agent.command, second.agent.command);
  assert.notEqual(
    first.agent.env.CLAUDE_CONFIG_DIR,
    second.agent.env.CLAUDE_CONFIG_DIR,
  );
  assert.ok(!existsSync(join(second.agent.env.HOME, "auth")));
  Object.assign(bot.agent, first.agent);
  const clean = isolateProfileEnv(bot, {
    ...bot.agent.env,
    ANTHROPIC_AUTH_TOKEN: "synthetic",
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic",
    OPENAI_API_KEY: "synthetic",
  });
  assert.equal(clean.HOME, first.agent.env.HOME);
  assert.equal(clean.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(clean.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  await run("3", "1", "s");
  assert.equal(list()[0].name, "work");
  await run("3", "2", "y", "s");
  assert.ok(existsSync(second.agent.env.HOME));
  assert.ok(!list().some((p) => p.name === "personal"));
  assert.ok(list().some((p) => p.name.includes("default account")));
});

test("disallow profile aliases and preserve unmanaged account environments", (t) => {
  const { dir, list } = fixture(t);
  symlinkSync(dir, join(dir, "profiles"));
  assert.throws(list);
  const env = { ANTHROPIC_API_KEY: "synthetic" };
  assert.deepEqual(isolateProfileEnv(botDefaults("old", dir), env), env);
});

test("save prints only short login commands for newly published profiles", async (t) => {
  const { dir, run, list } = fixture(t);
  const pi = harness(dir, "pi");
  mkdirSync(pi.binDir, { recursive: true });
  for (const file of [pi.agent.command, join(pi.binDir, "pi")])
    writeFileSync(file, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const commands = () => {
    const output = lines.splice(0).join("\n");
    assert.doesNotMatch(
      output,
      /env -i|unverified|export PATH|node_modules|FIO_PROFILE/i,
    );
    return output
      .split("\n")
      .map((line) => line.trim().replace(/^Sign in with: /, ""))
      .filter((line) => line.includes("fio login"));
  };
  await run("1", "2", "work", "s");
  assert.deepEqual(commands(), ["fio login work"]);
  const work = list()[0];
  await run("1", "6", "coder", "s");
  assert.deepEqual(commands(), ["fio login coder"]);
  assert.deepEqual(list()[0], work);
  await run("2", "1", "second account", "2", "2", "other", "s");
  assert.deepEqual(commands(), [
    "fio login 'second account'",
    "fio login other",
  ]);
  await run("s");
  await run("3", "2", "y", "s");
  await run("1", "2", "/b", "b");
  assert.deepEqual(commands(), []);
  await run("1", "2", "deleted", "3", "3", "y", "s");
  assert.deepEqual(commands(), ["fio login deleted"]);
  assert.ok(!list().some((p) => p.name === "deleted"));
});

test("cancel at a tag prompt returns to the menu before discarding the draft", async (t) => {
  const { run, list } = fixture(t);
  assert.equal(await run("1", "2", "work", "2", "1", "/b", "b"), "back");
  assert.deepEqual(
    list().map((p) => p.name),
    ["work", "Claude Code (default account)"],
  );
});

test("concurrent config edits cancel deletion before publishing", async (t) => {
  const { dir, run, list, status } = fixture(t);
  await run("1", "2", "primary", "2", "1", "spare", "s");
  const file = (status.configFile = join(dir, "fio.yaml"));
  writeFileSync(
    file,
    "bots: [{name: bot, channel: {type: console}, agent: {command: example}}]",
  );
  const edit = harnessDraft(status);
  const inputs = ["3", "1", "y", "s"];
  await assert.rejects(
    profileMenu(
      {
        async ask() {
          if (inputs.length === 1)
            writeFileSync(file, "bots: [{name: updated}]");
          return inputs.shift()!;
        },
      },
      status,
      edit,
    ).then((action) => {
      assert.equal(action, "save");
      edit.commit();
    }),
    /config changed/i,
  );
  assert.equal(list()[0].name, "primary");
});
test("an installed legacy Claude account can create a named duplicate without importing its HOME", async (t) => {
  const { run, list } = fixture(t);
  await run("2", "1", "separate", "s");
  assert.deepEqual(
    list().map((p) => p.name),
    ["separate", "Claude Code (default account)"],
  );
  assert.notEqual(list()[0].agent.env.HOME, undefined);
  assert.equal(list()[1].agent.env.HOME, undefined);
});

test("reload validation rejects an empty managed profile ID", () => {
  const status = inspectConfig(
    JSON.stringify({
      bots: [
        {
          name: "mock",
          channel: { type: "console" },
          agent: { command: "mock-acp", env: { FIO_PROFILE: "" } },
        },
      ],
    }),
    { baseDir: process.cwd(), env: {} },
  );
  assert.match(
    status.errors[0].join(";"),
    /invalid managed profile environment/,
  );
});

test("login resolves only a saved, safe named account with the bot's exact environment", async (t) => {
  const { dir, run, list, status, bot } = fixture(t);
  await run("1", "2", "Work", "s");
  const saved = list()[0];
  Object.assign(bot.agent, saved.agent);
  const old = process.env;
  process.env = {
    PATH: "/usr/bin",
    USER: "fake",
    TERM: "xterm",
    HOME: dir,
    ANTHROPIC_API_KEY: "synthetic",
  };
  t.after(() => {
    process.env = old;
  });
  assert.deepEqual(resolveProfile(status, "work"), {
    name: "Work",
    preset: "claude",
    binDir: harness(dir, "claude").binDir,
    env: agentEnv(bot, status.bots),
  });
  assert.throws(
    () => resolveProfile(status, "Claude Code (default account)"),
    /profile/i,
  );
  assert.throws(() => resolveProfile(status, "../unknown"), /profile/i);
  symlinkSync(dir, saved.agent.env.CLAUDE_CONFIG_DIR);
  assert.throws(() => resolveProfile(status, "Work"), /unsafe/i);
});

test("login never falls back to PATH for missing or unsafe installations", async (t) => {
  const { dir, run, status } = fixture(t);
  await run("1", "2", "work", "s");
  const cli = join(harness(dir, "claude").binDir, "claude");
  rmSync(cli);
  assert.throws(() => resolveProfile(status, "work"), /install/i);
  symlinkSync(process.execPath, cli);
  assert.throws(() => resolveProfile(status, "work"), /install/i);
});

test("Harnesses shows installed, named and mixed accounts under each harness", async (t) => {
  const { run, list, bot } = fixture(t);
  const screens: string[] = [];
  t.mock.method(console, "log", (line: string) => screens.push(line));
  await run("b");
  const installedOnly = screens.join("\n");
  assert.match(
    installedOnly,
    /\nHarnesses\n  • Claude Code · installed, no named account\n/,
  );
  assert.doesNotMatch(
    installedOnly,
    /Install harness|Default accounts|default account/,
  );
  assert.doesNotMatch(installedOnly, /Remove account|Rename tag/);

  await run("1", "2", "work", "s");
  screens.length = 0;
  await run("3", "b", "s");
  const singleNamed = screens.join("\n");
  assert.doesNotMatch(singleNamed, /Remove account/);
  assert.match(singleNamed, /\nHarnesses\n  • Claude Code · work\n/);
  assert.equal(singleNamed.match(/  • Claude Code/g)?.length, 2);
  assert.doesNotMatch(
    singleNamed,
    /Named profiles|Default accounts|default account|\n    - work\b|2 - Claude Code/,
  );
  assert.equal(list()[0].name, "work");

  await run("2", "1", "personal", "s");
  screens.length = 0;
  await run("b");
  const multiNamed = screens.join("\n");
  assert.match(
    multiNamed,
    /\nHarnesses\n  • Claude Code\n    - work\n    - personal\n/,
  );
  assert.equal(multiNamed.match(/Claude Code/g)?.length, 1);

  // When a bot still uses the legacy default installation alongside a named account, disambiguate both.
  const defaultAgent = list().find((p) => !p.agent.env.FIO_PROFILE)!.agent;
  Object.assign(bot.agent, defaultAgent);
  screens.length = 0;
  await run("4", "b", "b");
  const withLegacyDefault = screens.join("\n");
  assert.match(
    withLegacyDefault,
    /\nHarnesses\n  • Claude Code\n    - work\n    - personal\n    - default in use\n/,
  );
  assert.doesNotMatch(withLegacyDefault, /read-only/i);
  assert.match(
    withLegacyDefault,
    /1 - Claude Code · work\n2 - Claude Code · personal\n3 - Claude Code \(default in use\)/,
  );
});

test("Rename tag numbers only named profiles and explains the other harnesses", async (t) => {
  const { dir, run, list, bot } = fixture(t);
  for (const id of ["pimcp", "codex", "opencode"]) {
    const h = harness(dir, id);
    mkdirSync(h.binDir, { recursive: true });
    for (const path of [h.agent.command, join(h.binDir, h.preset.cli ?? id)])
      writeFileSync(path, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  }
  Object.assign(bot.agent, harness(dir, "codex").agent);
  writeFileSync(
    join(harness(dir, "claude").binDir, "claude"),
    `#!/bin/sh
if [ -n "$FIO_PROFILE" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi
`,
  );
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("1", "2", "work", "1", "7", "coder", "s");
  const before = list();
  lines.length = 0;
  await run("3", "3", "/b", "s");
  const output = lines.join("\n");
  assert.ok(
    output.includes(
      "Harnesses\n" +
        "  • Claude Code · work · Signed in\n" +
        "  • Codex · default in use\n" +
        "  • OpenCode · installed, no named account\n" +
        "  • Pi with MCP · coder",
    ),
  );
  assert.doesNotMatch(output, /read-only/i);
  const picker = output.split("\nRename tag\n")[1]?.split("\nb - Cancel")[0];
  assert.equal(
    picker,
    "1 - Claude Code · work · Signed in\n2 - Pi with MCP · coder\n3 - Codex (default in use)",
  );
  assert.deepEqual(list(), before);
});

test("preset tags keep their status in Harnesses and Rename tag, including drafts", async (t) => {
  const { dir, run, list } = fixture(t);
  writeFileSync(
    join(harness(dir, "claude").binDir, "claude"),
    `#!/bin/sh
echo '{"loggedIn":false}'
`,
  );
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("1", "2", "", "s");
  lines.length = 0;
  await run("3", "1", "updated", "b");
  const out = lines.join("\n");
  assert.match(out, /• Claude Code · claude · Signed out/);
  assert.match(out, /1 - Claude Code · claude · Signed out/);
  assert.match(out, /• Claude Code · updated · Signed out/);
  assert.equal(list()[0].name, "claude");
});

test("Rename tag offers bound defaults and omits unverified unbound defaults", async (t) => {
  const { dir, bot, run, prompts } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("s");
  const unverifiedPicker = lines
    .join("\n")
    .split("\nRename tag\n")[1]
    ?.split("\nHarnesses\n")[0];
  assert.doesNotMatch(lines.join("\n"), /Rename tag/);
  assert.doesNotMatch(unverifiedPicker ?? "", /1 - Claude Code/);
  assert.ok(!existsSync(join(dir, "profiles")));

  Object.assign(bot.agent, harness(dir, "claude").agent);
  lines.length = 0;
  await run("3", "b", "s");
  const boundPicker = lines
    .join("\n")
    .split("\nRename tag\n")[1]
    ?.split("\nHarnesses\n")[0];
  assert.match(boundPicker ?? "", /1 - Claude Code \(default in use\)/);
  assert.ok(!existsSync(join(dir, "profiles")));
  assert.ok(prompts.some(([label]) => label === "Account number"));
});

test("profile pickers show vertical actions, cancel just the selection and keep immediate accounts", async (t) => {
  const { run, list } = fixture(t);
  const screens: string[] = [];
  t.mock.method(console, "log", (line: string) => screens.push(line));
  await run("1", "2", "work", "s");
  for (const key of ["1", "2", "3", "4", "5"]) {
    const name = "new-" + key;
    screens.length = 0;
    assert.equal(await run("2", "1", name, key, "b", key, "b", "s"), "save");
    assert.equal(list().at(-2)?.name, name);
    const out = screens.join("\n");
    assert.equal(out.match(/^b - Cancel$/gm)?.length, 3);
    assert.equal(
      out.match(/b - Back without saving\ns - Save and back/g)?.length,
      4,
    );
    assert.doesNotMatch(out, /^q - /m);
    if (key === "4") {
      assert.match(out, /\d+ - Claude Code · new-3\b/);
      assert.match(out, /\d+ - Claude Code · new-4\b/);
    }
  }
  await run("2", "1", "scratch", "3", "b", "b");
  assert.ok(list().some((p) => p.name === "scratch"));
});

test("the login menu checks saved accounts privately and skips accounts added during the visit", async (t) => {
  const { dir, run, list } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  writeFileSync(
    join(harness(dir, "claude").binDir, "claude"),
    `#!/bin/sh
[ "$*" = "auth status" ] || exit 1
echo '{"loggedIn":true,"email":"private@example.org"}'
echo called >> "$HOME/status-trace"
`,
  );
  await run("1", "2", "work", "s");
  const home = list()[0].agent.env.HOME;
  assert.ok(!existsSync(join(home, "status-trace")));
  await run("2", "1", "pending", "b");
  assert.ok(list().some((p) => p.name === "pending"));
  const out = lines.join("\n");
  assert.match(out, /Claude Code\n    - work · Signed in/);
  assert.doesNotMatch(out, /loggedIn|private@|pending .*Signed in|unverified/);
  assert.ok(existsSync(join(home, "status-trace")));
});

test("corrupt registry errors omit the contents of the private index", (t) => {
  const { dir, status } = fixture(t);
  mkdirSync(join(dir, "profiles"));
  writeFileSync(join(dir, "profiles/index.json"), "private-synthetic-payload");
  assert.throws(
    () => resolveProfile(status, "work"),
    /^Error: Invalid profile index\.$/,
  );
});

test("login keeps reserved values out of the environment without any active bots", async (t) => {
  const { dir, run } = fixture(t);
  await run("1", "2", "work", "s");
  const old = process.env;
  process.env = {
    PATH: "/usr/bin",
    TERM: "reserved",
    USER: "web-secret",
    LANG: "reserved",
  };
  t.after(() => {
    process.env = old;
  });
  writeFileSync(
    join(dir, "web.json"),
    JSON.stringify({
      search: ["exa"],
      extract: [],
      keys: { exa: "web-secret" },
    }),
    { mode: 0o600 },
  );
  const first = {
    dataDir: dir,
    bots: [],
    errors: [],
    reservedPaths: [],
    mcpPrivateHosts: [],
    configFile: undefined,
  };
  assert.equal(resolveProfile(first, "work").env.USER, undefined);
  const retired = inspectConfig(
    "bots: []\nretired_bots: [{name: retired, paths: []}]\nreserved_token_envs: [TERM]",
    { baseDir: dir, dataDir: dir, env: process.env },
  );
  const { env } = resolveProfile(retired, "work");
  assert.equal(env.TERM, undefined);
  assert.equal(env.LANG, undefined);
  assert.equal(env.USER, undefined);
});

test(
  "one stalled status check cannot hide another saved profile's response",
  { timeout: 5000 },
  async (t) => {
    const { dir, run, list } = fixture(t);
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => lines.push(line));
    await run("1", "2", "slow", "2", "1", "fast", "s");
    writeFileSync(join(list()[0].agent.env.HOME, "slow"), "");
    writeFileSync(
      join(harness(dir, "claude").binDir, "claude"),
      `#!/bin/sh
if [ -f slow ]; then exec sleep 10; fi
echo '{"loggedIn":true}'
`,
    );
    await run("b");
    assert.doesNotMatch(lines.join("\n"), /slow .*Signed in/);
    assert.match(lines.join("\n"), /fast .*Signed in/);
  },
);

test("a login command preserves a nondefault config when copied into the same shell", async (t) => {
  const { dir, run, status } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  status.configFile = join(dir, "alternate file.yaml");
  await run("1", "2", "work", "s");
  assert.ok(
    lines.includes(
      "Sign in with: fio login work --config '" + status.configFile + "'",
    ),
  );
});

test("Add account replaces Duplicate, lists each installation once, and points to accessible login", async (t) => {
  const { run, status } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("2", "1", "work", "s");
  const firstOut = lines.join("\n");
  assert.match(
    firstOut,
    /1 - New\n2 - Add account\n3 - Rename tag\n4 - Uninstall harness\n5 - Check for updates\nb - Back without saving\ns - Save and back/,
  );
  assert.doesNotMatch(firstOut, /Duplicate|Default accounts|default account/);
  assert.match(firstOut, /1 - Claude Code\nb - Cancel/);
  assert.match(firstOut, /saves this account now/);
  assert.match(firstOut, /Sign in with: fio login work/);
  assert.doesNotMatch(firstOut, /export PATH|env -i|node_modules/);

  lines.length = 0;
  await run("2", "b", "b");
  const addPicker = lines.join("\n");
  assert.match(addPicker, /\n1 - Claude Code\nb - Cancel/);
  assert.doesNotMatch(
    addPicker,
    /2 - Claude Code|Default accounts|default account/,
  );

  assert.throws(
    () => resolveProfile(status, "missing"),
    /Check Harnesses in fio setup\./,
  );
});

test("deleting an account requires explicit confirmation", async (t) => {
  const { run, list } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("1", "2", "work", "2", "1", "spare", "s");
  const home = list()[0].agent.env.HOME;

  lines.length = 0;
  await run("3", "1", "", "3", "1", "n", "3", "1", "b", "s");
  assert.equal(list()[0].name, "work");
  assert.equal(lines.join("\n").match(/Removal cancelled\./g)?.length, 3);

  lines.length = 0;
  await run("3", "1", "y", "s");
  assert.ok(!list().some((p) => p.name === "work"));
  assert.ok(existsSync(home));
  assert.match(lines.join("\n"), /Removal of "work" staged/);
});

test("New confirms OpenCode with an editable default tag accepted by Enter", async (t) => {
  const { dir, run, list, prompts } = fixture(t);
  const h = harness(dir, "opencode");
  mkdirSync(h.binDir, { recursive: true });
  writeFileSync(h.agent.command, "", { mode: 0o700 });
  const lines: string[] = [];
  t.mock.method(console, "log", (msg: string) => lines.push(msg));
  await run("1", "6", "", "s");
  assert.deepEqual(prompts[2], ["Account tag", "opencode"]);
  assert.match(lines.join("\n"), /Selected OpenCode.*Enter.*opencode/s);
  assert.equal(list()[0].name, "opencode");
  assert.match(lines.join("\n"), /fio login opencode/);
});

test("single-letter shortcuts are literal tags and a second account requires explicit input", async (t) => {
  const { run, list, prompts } = fixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (msg: string) => lines.push(msg));
  await run("1", "2", "s", "2", "1", "", "S", "q", "2", "1", "b", "s");
  assert.deepEqual(
    list()
      .slice(0, 3)
      .map((p) => p.name),
    ["s", "q", "b"],
  );
  assert.deepEqual(
    prompts
      .filter(([label]) => label === "Account tag")
      .map(([, value]) => value),
    ["claude", undefined, undefined, undefined, undefined],
  );
  assert.match(lines.join("\n"), /saves this account now.*fio login s/s);
  assert.match(lines.join("\n"), /unique tag/i);
  assert.match(lines.join("\n"), /\/b - Cancel/);
});

test("rename keeps the bound UUID, login files and other tags, rejects collisions and supports discard", async (t) => {
  const { run, list, bot, status } = fixture(t);
  t.mock.method(console, "log", () => {});
  await run("1", "2", "work", "2", "1", "other", "s");
  const saved = list()[0];
  Object.assign(bot.agent, saved.agent);
  const login = join(saved.agent.env.HOME, "auth");
  writeFileSync(login, "fixture");
  await run("4", "1", "discard", "b");
  assert.equal(list()[0].name, "work");
  await run("4", "1", "OTHER", "renamed", "s");
  assert.deepEqual(list()[0], { ...saved, name: "renamed" });
  assert.equal(list()[1].name, "other");
  assert.equal(
    resolveProfile(status, "renamed").env.FIO_PROFILE,
    bot.agent.env.FIO_PROFILE,
  );
  assert.equal(readFileSync(login, "utf8"), "fixture");
  assert.throws(() => resolveProfile(status, "work"), /Unknown/);
});

test("immediate Add account checks config edits and locks before login", async (t) => {
  const { dir, status, list } = fixture(t);
  const screens: string[] = [];
  t.mock.method(console, "log", (line: string) => screens.push(line));
  status.configFile = join(dir, "fio.yaml");
  const h = harness(dir, "claude");
  const lock = status.configFile + ".lock";
  for (const change of [
    () => writeFileSync(status.configFile!, "bots: []"),
    () => mkdirSync(lock),
  ]) {
    const inputs = ["2", "1", "new", "s"];
    screens.length = 0;
    await profileMenu(
      {
        async ask() {
          assert.ok(inputs.length);
          if (inputs.length === 2) change();
          return inputs.shift()!;
        },
      },
      status,
    );
    assert.match(screens.join("\n"), /config.*Account not saved/i);
    assert.doesNotMatch(screens.join("\n"), /fio login new/);
    assert.ok(!existsSync(join(dir, "profiles")));
    assert.equal(list().length, 1);
  }
  assert.ok(h.installed());
});

test("profile delete confirmation is visible on TTY and discards pasted extra answers", async (t) => {
  const { run, status, list } = fixture(t);
  t.mock.method(console, "log", () => {});
  await run("1", "2", "work", "2", "1", "spare", "s");
  assert.equal(list()[0].name, "work");

  const prev = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", {
    value: true,
    configurable: true,
  });
  t.after(() => {
    if (prev) Object.defineProperty(process.stdout, "isTTY", prev);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });
  const queue = ["3", "1", "s"];
  const events: string[] = [];
  await profileMenu(
    {
      ask: async () => {
        assert.ok(queue.length);
        return queue.shift()!;
      },
      read: async (prompt, secret) => {
        assert.equal(secret, false);
        assert.match(prompt, /Remove .*work/);
        events.push("visible");
        return "n";
      },
      discardPaste: async () => {
        events.push("discard");
      },
    },
    status,
  );
  assert.deepEqual(events, ["visible", "discard"]);
  assert.equal(list()[0].name, "work");
});

test("Harnesses and Rename tag show bound Codex, verified signed-in personal Claude default, named accounts, and no unverified unbound defaults", async (t) => {
  const { dir, run, bot, list } = fixture(t);
  for (const id of ["codex", "opencode"]) {
    const h = harness(dir, id);
    mkdirSync(h.binDir, { recursive: true });
    for (const path of [h.agent.command, join(h.binDir, id)])
      writeFileSync(path, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  }
  Object.assign(bot.agent, harness(dir, "codex").agent);
  writeFileSync(
    join(harness(dir, "claude").binDir, "claude"),
    `#!/bin/sh
[ "$*" = "auth status" ] || exit 1
echo '{"loggedIn":true}'
`,
  );
  await run("1", "2", "claude-work", "1", "6", "opencode", "s");
  // Even if a saved alias exists for an unbound unverified harness (opencode), it must not appear.
  const indexPath = join(dir, "profiles", "index.json");
  const savedEntries = JSON.parse(readFileSync(indexPath, "utf8"));
  savedEntries.push({
    name: "ghost-opencode",
    preset: "opencode",
    default: true,
  });
  writeFileSync(indexPath, JSON.stringify(savedEntries) + "\n");

  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run("3", "b", "b");
  const out = lines.join("\n");
  assert.doesNotMatch(out, /read-only/i);
  assert.doesNotMatch(out, /ghost-opencode/);
  assert.match(
    out,
    /\nHarnesses\n  • Claude Code\n    - claude-work · Signed in\n    - default · Signed in\n  • Codex · default in use\n  • OpenCode · opencode\n/,
  );
  const picker = out.split("\nRename tag\n")[1]?.split("\nb - Cancel")[0];
  assert.equal(
    picker,
    [
      "1 - Claude Code · claude-work · Signed in",
      "2 - OpenCode · opencode",
      "3 - Claude Code (default) · Signed in",
      "4 - Codex (default in use)",
    ].join("\n"),
  );

  // Transactional alias rename: discard on b, persist on s.
  await run("3", "3", "personal", "b");
  assert.ok(!list().some((p) => p.name === "personal"));
  await run("3", "3", "personal", "s");
  assert.ok(list().some((p) => p.name === "personal" && p.preset === "claude"));
});

test("immediate create checks collision against both original and draft aliases", async (t) => {
  const { dir, run, bot, list } = fixture(t);
  const codex = harness(dir, "codex");
  mkdirSync(codex.binDir, { recursive: true });
  for (const path of [codex.agent.command, join(codex.binDir, "codex")])
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  Object.assign(bot.agent, codex.agent);

  // Save an initial alias for bound codex default.
  await run("3", "1", "old-codex", "s");
  assert.ok(list().some((p) => p.name === "old-codex"));

  // Simulate TTY for immediate create, draft-rename old-codex -> new-codex,
  // then try immediate create with both old-codex (original) and new-codex (draft).
  const prevIn = process.stdin.isTTY;
  const prevOut = process.stdout.isTTY;
  Object.defineProperty(process.stdin, "isTTY", {
    value: true,
    configurable: true,
  });
  Object.defineProperty(process.stdout, "isTTY", {
    value: true,
    configurable: true,
  });
  t.after(() => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: prevIn,
      configurable: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      value: prevOut,
      configurable: true,
    });
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await run(
    "3",
    "1",
    "new-codex",
    "1",
    "2",
    "old-codex",
    "new-codex",
    "/b",
    "b",
  );
  const out = lines.join("\n");
  assert.equal(out.match(/Use a unique tag/g)?.length, 2);
  // Discarded with b: original alias remains intact.
  assert.ok(list().some((p) => p.name === "old-codex"));
  assert.ok(!list().some((p) => p.name === "new-codex"));
});

test("profileMenu hides Gemini from New and Add account while preserving existing profiles and uninstall", async (t) => {
  const { dir, run } = fixture(t);
  const gemini = harness(dir, "gemini");
  mkdirSync(gemini.binDir, { recursive: true });
  writeFileSync(gemini.agent.command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  // Case 1: Gemini installed with NO named account.
  const lines1: string[] = [];
  t.mock.method(console, "log", (line: string) => lines1.push(line));
  await run("1", "b", "2", "b", "3", "b", "b");
  const out1 = lines1.join("\n");

  const expectedNew =
    "1 - Antigravity CLI\n2 - Claude Code\n3 - Codex\n4 - Devin CLI\n5 - GitHub Copilot\n6 - OpenCode\n7 - Pi with MCP\nb - Cancel";
  assert.ok(out1.includes(expectedNew), out1);
  assert.doesNotMatch(out1, /Add account · Gemini CLI/);
  // Add account should only list Claude Code (not Gemini CLI).
  // Uninstall harness must still list Gemini CLI.
  const afterNew = out1.split(expectedNew)[1] ?? "";
  assert.match(afterNew, /1 - Claude Code\nb - Cancel/);
  assert.match(afterNew, /2 - Gemini CLI\nb - Cancel/);

  // Case 2: Existing saved Gemini profile is still visible, loginable, and uninstallable,
  // while 2 - Add account still hides Gemini CLI.
  const id = "22222222-2222-2222-2222-222222222222";
  mkdirSync(join(dir, "profiles", id), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "profiles", "index.json"),
    JSON.stringify([{ name: "legacy-gem", preset: "gemini", id }]),
    { mode: 0o600 },
  );
  const lines2: string[] = [];
  t.mock.method(console, "log", (line: string) => lines2.push(line));
  await run("2", "b", "3", "b", "4", "b", "b");
  const out2 = lines2.join("\n");
  assert.match(out2, /• Gemini CLI · legacy-gem/);
  assert.match(
    out2,
    /1 - Gemini CLI · legacy-gem\nb - Cancel[\s\S]*2 - Gemini CLI\nb - Cancel/,
  );
  assert.doesNotMatch(
    out2.split("1 - Gemini CLI · legacy-gem")[0] ?? "",
    /2 - Gemini CLI/,
  );
});
