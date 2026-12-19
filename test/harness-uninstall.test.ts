import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectConfig } from "../src/config.js";
import { prepareUninstall } from "../src/harness-uninstall.js";
import { harness } from "../src/harnesses.js";
import { openCodeGo } from "../src/profile-login.js";
import { harnessDraft, profileMenu, listProfiles } from "../src/profiles.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-backup-"));
  const path = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const h = harness(dir, "opencode");
  const file = join(dir, "fio.yaml");
  const config = (command: string) =>
    JSON.stringify({
      bots: [
        {
          name: "coder",
          enabled: false,
          channel: { type: "console" },
          agent: { command },
        },
      ],
    });
  writeFileSync(file, config("custom"));
  const status = inspectConfig(readFileSync(file, "utf8"), {
    configFile: file,
    baseDir: dir,
    dataDir: dir,
    env: {},
  });
  mkdirSync(h.binDir, { recursive: true });
  writeFileSync(join(h.prefix, "node_modules", "cli"), "original", {
    mode: 0o700,
  });
  symlinkSync("../cli", h.agent.command);
  writeFileSync(
    join(dir, "npm"),
    `#!/bin/sh
[ "$1 $2" = "install --prefix" ] || exit 1
bin="$3/node_modules/.bin"
/bin/mkdir -p "$bin"
echo replacement > "$bin/opencode"
/bin/chmod +x "$bin/opencode"
`,
    { mode: 0o700 },
  );
  const lines: string[] = [];
  t.mock.method(console, "log", (msg: string) => lines.push(msg));
  async function run(...answers: (string | (() => string))[]) {
    lines.length = 0;
    const edit = harnessDraft(status);
    const result = await profileMenu(
      {
        async ask(label, fallback) {
          lines.push(label);
          const next = answers.shift();
          const value = typeof next === "function" ? next() : next;
          assert.notEqual(value, undefined, "unexpected prompt " + label);
          if (
            label === "Choice" &&
            typeof value === "string" &&
            ["Rename tag", "Uninstall harness"].includes(value)
          ) {
            const action = value;
            const menu = lines.at(-2)!;
            const choice = menu
              .split("\n")
              .find((line) => line.endsWith(" - " + action));
            assert.ok(choice, menu);
            return choice[0];
          }
          return value || fallback || "";
        },
      },
      status,
      edit,
    );
    if (result === "save") edit.commit();
    return lines.join("\n");
  }
  return {
    dir,
    lines,
    h,
    file,
    status,
    config,
    run,
    list: () => listProfiles(dir, status.bots, status),
  };
}

// Inject a race or I/O error at the syscall boundary, including named imports.
function interceptRename(
  t: TestContext,
  before: (from: string, to: string) => void,
) {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    before(from, to);
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function interceptRollback(
  t: TestContext,
  before: ((from: string, to: string) => void) | "unsupported",
) {
  const spawn = childProcess.spawnSync;
  const helper = t.mock.method(
    childProcess,
    "spawnSync",
    (file: string, args: string[], options: SpawnSyncOptions) => {
      if (file === "/usr/bin/python3" && args[2].includes("renameat2")) {
        if (before === "unsupported")
          return { status: null, error: new Error("ENOENT") };
        const { stdio } = options;
        assert.ok(Array.isArray(stdio));
        const [, , , from, to] = stdio;
        if (from !== to)
          before(
            readlinkSync(`/proc/self/fd/${from}`),
            readlinkSync(`/proc/self/fd/${to}`),
          );
      }
      return spawn(file, args, options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    helper.mock.restore();
    syncBuiltinESMExports();
  });
}

for (const kind of [
  "agent",
  "inherited",
  "unset override",
  "MCP",
  "MCP via agent",
  "env",
]) {
  test("protects a bare command selected by PATH for " + kind, async (t) => {
    const { h, dir, status, run } = fixture(t);
    const bot = status.bots[0];
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const command = "custom-acp";
    symlinkSync(h.agent.command, join(bin, command));
    if (kind.startsWith("MCP"))
      bot.mcpServers = [
        {
          name: "legacy",
          command,
          args: [],
          env: kind === "MCP" ? { PATH: bin } : {},
        },
      ];
    else if (kind === "env") {
      bot.agent.command = "env";
      bot.agent.args = ["PATH=" + bin, command];
    } else bot.agent.command = command;
    if (kind === "inherited" || kind === "unset override")
      process.env.PATH = bin;
    if (kind === "unset override") bot.agent.env.PATH = "${MISSING_PATH}";
    if (kind === "agent" || kind === "MCP via agent")
      bot.agent.env.PATH = "${PATH}:" + bin;
    assert.match(
      await run("Uninstall harness", "1", "opencode", "s"),
      /in use/i,
    );
    assert.ok(h.installed());
  });
}

for (const component of [false, true]) {
  test(
    "protects an intermediate managed symlink " +
      (component ? "in a directory" : "at the leaf"),
    async (t) => {
      const { h, dir, status, run } = fixture(t);
      const alias = join(dir, "alias");
      const bridge = join(h.prefix, "node_modules", "bridge");
      symlinkSync(component ? dir : join(dir, "npm"), bridge);
      symlinkSync(bridge, alias);
      status.bots[0].agent.command = component ? join(alias, "npm") : alias;
      assert.match(
        await run("Uninstall harness", "1", "opencode", "s"),
        /in use/i,
      );
      assert.ok(h.installed());
    },
  );
}

for (const options of [[], ["-u", "NODE_OPTIONS"], ["-C", "work"]]) {
  test(
    "env HOME protects an account with options " + JSON.stringify(options),
    async (t) => {
      const { dir, h, status, run, list } = fixture(t);
      await run("1", "6", "work", "s");
      await run("2", "1", "spare", "s");
      const agent = status.bots[0].agent;
      agent.command = "/usr/bin/env";
      agent.cwd = join(dir, "cwd");
      mkdirSync(join(agent.cwd, "work"), { recursive: true });
      agent.args = [
        ...options,
        "HOME=" + list()[0].agent.env.HOME,
        h.agent.command,
      ];
      assert.match(await run("3", "1", "y", "s"), /in use/i);
      assert.equal(list()[0].name, "work");
    },
  );
}

for (const args of [
  ["-S", "custom --flag"],
  ["-u"],
  ["-C"],
  ["-u", "NODE_OPTIONS", "HOME=work"],
]) {
  test(
    "unresolved env arguments block uninstall " + JSON.stringify(args),
    async (t) => {
      const { h, status, run } = fixture(t);
      status.bots[0].agent.command = "/usr/bin/env";
      status.bots[0].agent.args = args;
      assert.match(
        await run("Uninstall harness", "1", "opencode", "s"),
        /unsafe|in use/i,
      );
      assert.ok(h.installed());
    },
  );
}

test("resolved env options and an unrelated script allow uninstall", async (t) => {
  const { dir, h, status, run } = fixture(t);
  const agent = status.bots[0].agent;
  agent.cwd = join(dir, "cwd");
  mkdirSync(join(agent.cwd, "work"), { recursive: true });
  writeFileSync(join(agent.cwd, "work", "agent.js"), "unrelated");
  agent.command = "/usr/bin/env";
  agent.args = [
    "-u",
    "NODE_OPTIONS",
    "-C",
    "work",
    "--",
    "HOME=.",
    "/usr/bin/node",
    "agent.js",
  ];
  assert.match(await run("Uninstall harness", "1", "opencode", "s"), /Backup:/);
  assert.ok(!h.installed());
});

for (const wrapper of [false, true]) {
  test(
    "protects a bare script in " + (wrapper ? "env -C" : "the agent cwd"),
    async (t) => {
      const { dir, h, status, run } = fixture(t);
      const agent = status.bots[0].agent;
      const cwd = join(dir, "cwd");
      const work = join(cwd, "work");
      mkdirSync(work, { recursive: true });
      agent.cwd = wrapper ? cwd : work;
      agent.command = wrapper ? "/usr/bin/env" : "/usr/bin/node";
      agent.args = wrapper
        ? ["-C", "work", "/usr/bin/node", "agent.js"]
        : ["agent.js"];
      const bridge = join(h.prefix, "node_modules", "script");
      symlinkSync(join(dir, "npm"), bridge);
      symlinkSync(bridge, join(work, "agent.js"));
      assert.match(
        await run("Uninstall harness", "1", "opencode", "s"),
        /in use/i,
      );
      assert.ok(h.installed());
    },
  );
}

for (const kind of [
  "reservation",
  "credentials",
  "fio.sqlite",
  "memory",
  "config",
]) {
  test("protects a managed symlink on the path to " + kind, (t) => {
    const { dir, h, status } = fixture(t);
    const alias = join(dir, kind);
    const bridge = join(h.prefix, "node_modules", "bridge");
    const external = join(dir, "external");
    if (kind === "config") {
      renameSync(status.configFile!, external);
      status.configFile = alias;
    } else mkdirSync(external);
    symlinkSync(external, bridge);
    symlinkSync(bridge, alias);
    if (kind === "reservation")
      status.reservedPaths.push(join(alias, "reserved"));
    if (kind === "memory") status.bots[0].memoryDir = alias;
    assert.throws(() => prepareUninstall(status, "opencode"), /unsafe/i);
    assert.ok(h.installed());
    assert.ok(existsSync(alias));
  });
}

test("uninstall fails before moving modules without atomic rollback support", async (t) => {
  const { h, run } = fixture(t);
  let moved = false;
  interceptRename(t, () => {
    moved = true;
  });
  interceptRollback(t, "unsupported");
  await assert.rejects(
    run("Uninstall harness", "1", "opencode", "s"),
    /renameat2/,
  );
  assert.ok(!moved);
  assert.ok(h.installed());
});

for (const occupied of [false, true]) {
  test(
    "a swapped node_modules " +
      (occupied ? "stays in backup if occupied" : "is restored before failing"),
    async (t) => {
      const { dir, h, run } = fixture(t);
      const modules = join(h.prefix, "node_modules");
      const original = join(dir, "original");
      const replacement = join(dir, "replacement");
      mkdirSync(replacement);
      const expected = fs.statSync(replacement).ino;
      const rename = fs.renameSync;
      let backup = "";
      let occupant: number | undefined;
      interceptRename(t, (from, to) => {
        if (backup || !from.endsWith("/node_modules")) return;
        backup = join(readlinkSync(dirname(to)), "node_modules");
        rename(modules, original);
        rename(replacement, modules);
      });
      interceptRollback(t, () => {
        if (occupied) {
          // Race the restore itself, after any user-space destination check.
          mkdirSync(modules);
          occupant = fs.statSync(modules).ino;
        }
      });
      await assert.rejects(
        run("Uninstall harness", "1", "opencode", "s"),
        occupied ? /restore.*backup/i : /installation changed/i,
      );
      assert.equal(readFileSync(join(original, "cli"), "utf8"), "original");
      assert.equal(fs.statSync(modules).ino, occupied ? occupant : expected);
      if (occupied) assert.equal(fs.statSync(backup).ino, expected);
      else assert.ok(!existsSync(dirname(backup)));
    },
  );
}

test("a prefix swapped at rename cannot redirect the move", async (t) => {
  const { dir, h, run } = fixture(t);
  const other = join(dir, "other");
  const original = join(dir, "original");
  mkdirSync(join(other, "node_modules"), { recursive: true });
  const rename = fs.renameSync;
  let swapped = false;
  interceptRename(t, (from) => {
    if (swapped || !from.endsWith("/node_modules")) return;
    swapped = true;
    rename(h.prefix, original);
    symlinkSync(other, h.prefix);
  });
  await assert.rejects(
    run("Uninstall harness", "1", "opencode", "s"),
    /changed|unsafe/i,
  );
  assert.ok(swapped);
  assert.ok(existsSync(join(other, "node_modules")));
  assert.equal(
    readFileSync(join(original, "node_modules", "cli"), "utf8"),
    "original",
  );
});

test("replacing only the prefix after confirmation invalidates the plan", async (t) => {
  const { dir, h, run } = fixture(t);
  await assert.rejects(
    run("Uninstall harness", "1", "opencode", () => {
      const old = join(dir, "old");
      renameSync(h.prefix, old);
      mkdirSync(h.prefix);
      renameSync(join(old, "node_modules"), join(h.prefix, "node_modules"));
      return "s";
    }),
    /changed|unsafe/i,
  );
  assert.ok(h.installed());
});

for (const failure of ["second move", "index commit", "restoration"]) {
  test("uninstall rollback on failure of " + failure, async (t) => {
    const { dir, h, run, lines } = fixture(t);
    const second = harness(dir, "copilot");
    mkdirSync(second.binDir, { recursive: true });
    writeFileSync(second.agent.command, "fixture", { mode: 0o700 });
    const profiles = join(dir, "profiles");
    mkdirSync(profiles);
    const index = join(profiles, "index.json");
    const original = JSON.stringify([
      {
        name: "other",
        preset: "pi",
        id: "11111111-2222-3333-4444-555555555555",
      },
    ]);
    writeFileSync(index, original, { mode: 0o600 });
    let moves = 0;
    let staged = false;
    const restored: string[] = [];
    interceptRollback(t, (from, to) => {
      assert.match(basename(from), /^\..+-backup-/);
      restored.push(basename(to));
    });
    interceptRename(t, (from, to) => {
      if (from.endsWith("/node_modules")) {
        moves++;
        if (moves === 1)
          staged = readdirSync(profiles).some((name) => name.endsWith(".tmp"));
        if (moves === 2 && failure !== "index commit") {
          if (failure === "restoration") {
            mkdirSync(join(h.prefix, "node_modules"));
            // Losing the staged file must not mask a blocked restore.
            const tmp = readdirSync(profiles).find((name) =>
              name.endsWith(".tmp"),
            )!;
            rmSync(join(profiles, tmp));
          }
          throw new Error("move failed");
        }
      }
      if (to.endsWith("/index.json")) throw new Error("commit failed");
    });
    await assert.rejects(
      run(
        "Rename tag",
        "1",
        "renamed",
        "Uninstall harness",
        "2",
        "opencode",
        "Uninstall harness",
        "1",
        "copilot",
        "s",
      ),
      failure === "restoration"
        ? /restore.*opencode.*backup/i
        : /move failed|commit failed/,
    );
    assert.ok(moves >= 2);
    assert.ok(second.installed());
    if (failure === "index commit")
      assert.deepEqual(restored, ["copilot", "opencode"]);
    if (failure === "restoration")
      assert.deepEqual(readdirSync(join(h.prefix, "node_modules")), []);
    else assert.ok(h.installed());
    assert.ok(staged);
    assert.equal(readFileSync(index, "utf8"), original);
    assert.deepEqual(readdirSync(profiles), ["index.json"]);
    assert.doesNotMatch(lines.join("\n"), /Backup:/);
  });
}

test("uninstall needs the preset name and Save, moves only managed binaries and prints a recoverable backup", async (t) => {
  const { dir, h, run, list } = fixture(t);
  const other = join(h.prefix, "notes");
  writeFileSync(other, "keep");
  for (const answer of ["", "y", "wrong"]) {
    const out = await run("Uninstall harness", "1", answer, "s");
    assert.match(out, /Uninstall OpenCode.*type opencode/i);
    assert.match(out, /cancelled/i);
    assert.ok(h.installed());
  }
  await run("Uninstall harness", "1", "opencode", "b");
  assert.ok(h.installed());
  const out = await run("Uninstall harness", "1", "opencode", "s");
  assert.equal(h.installed(), false);
  assert.deepEqual(list(), []);
  assert.equal(readFileSync(other, "utf8"), "keep");
  const backup = /Backup: (.*)/.exec(out)?.[1];
  assert.ok(backup?.startsWith(join(dir, "harnesses") + "/"));
  assert.match(out, /restore/i);
  renameSync(backup!, join(h.prefix, "node_modules"));
  assert.equal(readFileSync(h.agent.command, "utf8"), "original");
});

test("remove account retains login files, uninstall and fixture reinstall create fresh tagged accounts", async (t) => {
  const { h, run, list } = fixture(t);
  await run("1", "6", "", "s");
  const home = list()[0].agent.env.HOME;
  writeFileSync(join(home, "auth"), "fixture");
  await run("2", "1", "spare", "s");
  await run("3", "1", "y", "s");
  assert.equal(list()[0].name, "spare");
  assert.ok(!list().some((p) => p.agent.env.HOME === home));
  assert.ok(h.installed());
  await run("Uninstall harness", "1", "remove opencode", "s");
  assert.ok(!h.installed());
  await run("1", "6", "", "2", "1", "personal", "s");
  assert.equal(readFileSync(h.agent.command, "utf8"), "replacement\n");
  assert.deepEqual(
    list()
      .slice(0, 2)
      .map((p) => p.name),
    ["opencode", "personal"],
  );
  assert.equal(readFileSync(join(home, "auth"), "utf8"), "fixture");
  for (const p of list().slice(0, 2))
    assert.ok(!existsSync(join(p.agent.env.HOME, "auth")));
});

test("uninstall distinguishes registered tags from bot references", async (t) => {
  const { h, status, run, list } = fixture(t);
  await run("1", "6", "work", "s");
  Object.assign(status.bots[0].agent, list()[0].agent);
  const out = await run("Uninstall harness", "1", "b");
  assert.match(out, /Account tags: work/);
  assert.match(out, /Harness in use by: coder[\s\S]*Reassign/);
  assert.doesNotMatch(out, /to confirm/);
  assert.equal(list()[0].name, "work");
  assert.ok(h.installed());
});

for (const kind of [
  "absolute",
  "bare",
  "alias",
  "PATH",
  "relative",
  "wrapper",
  "MCP",
  "saved YAML",
]) {
  test("blocks disabled legacy usage via " + kind, async (t) => {
    const { h, dir, status, file, run, config } = fixture(t);
    const bot = status.bots[0];
    if (kind === "absolute") bot.agent.command = h.agent.command;
    if (kind === "bare") bot.agent.command = "opencode";
    if (kind === "alias") {
      bot.agent.command = join(dir, "alias");
      symlinkSync(h.agent.command, bot.agent.command);
    }
    if (kind === "PATH") bot.agent.env.PATH = h.agent.env.PATH;
    if (kind === "relative") {
      bot.agent.cwd = join(dir, "work");
      bot.agent.command = "../harnesses/opencode/node_modules/.bin/opencode";
    }
    if (kind === "wrapper") bot.agent.args = [h.agent.command];
    if (kind === "MCP")
      bot.mcpServers = [
        { name: "legacy", command: h.agent.command, args: [], env: {} },
      ];
    if (kind === "saved YAML") writeFileSync(file, config(h.agent.command));
    assert.match(await run("Uninstall harness", "1", "s"), /in use/i);
    assert.ok(h.installed());
  });
}

for (const kind of [
  "config",
  "registry",
  "link",
  "replacement",
  "reservation",
]) {
  test(
    "rechecks " + kind + " before saving a confirmed uninstall",
    async (t) => {
      const { h, file, dir, run, status, config } = fixture(t);
      let changed = false;
      await assert.rejects(
        run("Uninstall harness", "1", "opencode", () => {
          changed = true;
          if (kind === "config") writeFileSync(file, config(h.agent.command));
          if (kind === "registry") {
            mkdirSync(join(dir, "profiles"));
            writeFileSync(
              join(dir, "profiles/index.json"),
              JSON.stringify([
                {
                  id: "11111111-2222-3333-4444-555555555555",
                  preset: "opencode",
                  name: "work",
                },
              ]),
            );
          }
          if (kind === "link" || kind === "replacement") {
            renameSync(h.prefix, join(dir, "moved"));
            if (kind === "link") symlinkSync(join(dir, "moved"), h.prefix);
            else {
              mkdirSync(h.binDir, { recursive: true });
              writeFileSync(h.agent.command, "changed", { mode: 0o700 });
            }
          }
          if (kind === "reservation")
            status.reservedPaths.push(join(h.prefix, "reserved"));
          return "s";
        }),
        /changed|unsafe|in use/i,
      );
      assert.ok(changed);
      assert.ok(existsSync(h.agent.command));
      assert.deepEqual(readdirSync(join(dir, "harnesses")), ["opencode"]);
    },
  );
}

test("a legacy HOME alias in the saved config protects an account even if the menu opened with stale bots", async (t) => {
  const { dir, h, file, run, list } = fixture(t);
  await run("1", "6", "work", "s");
  await run("2", "1", "spare", "s");
  const saved = list()[0];
  const alias = join(dir, "alias");
  symlinkSync(saved.agent.env.HOME, alias);
  writeFileSync(
    file,
    JSON.stringify({
      bots: [
        {
          name: "other",
          channel: { type: "console" },
          agent: { command: h.agent.command, env: { HOME: alias } },
        },
      ],
    }),
  );
  const output = await run("3", "1", "y", "s");
  assert.match(output, /in use/i);
  assert.equal(list()[0].name, "work");
});

for (const kind of [
  "expired reservation alias",
  "profile path",
  "config lock",
  "binary outside modules",
  "binary change",
]) {
  test("uninstall refuses " + kind, async (t) => {
    const { dir, h, file, status, run } = fixture(t);
    const modules = join(h.prefix, "node_modules");
    if (kind === "expired reservation alias") {
      const alias = join(dir, "old");
      status.reservedPaths.push(alias);
      symlinkSync(modules, alias);
    }
    if (kind === "profile path")
      status.bots[0].agent.env.HOME = join(modules, "account");
    if (kind === "config lock") mkdirSync(file + ".lock");
    if (kind === "binary outside modules") {
      const target = join(h.prefix, "external");
      writeFileSync(target, "outside", { mode: 0o700 });
      rmSync(h.agent.command);
      symlinkSync(target, h.agent.command);
    }
    if (kind === "binary change") {
      await assert.rejects(
        run("Uninstall harness", "1", "opencode", () => {
          renameSync(h.agent.command, join(h.binDir, "old"));
          writeFileSync(h.agent.command, "replacement", { mode: 0o700 });
          return "s";
        }),
        /changed|unsafe/i,
      );
    } else {
      const out = await run("Uninstall harness", "1", "opencode", "s");
      assert.match(out, /unsafe|in use|locked/i);
    }
    assert.ok(existsSync(h.agent.command));
  });
}

test("a failed installation in the same draft leaves the old binaries available", async (t) => {
  const { h, dir, run } = fixture(t);
  writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 1\n");
  assert.match(
    await run("Uninstall harness", "1", "opencode", "1", "2", "other", "s"),
    /Installation failed/,
  );
  assert.ok(h.installed());
});

test("a changed second harness prevents either pending uninstall", async (t) => {
  const { h, dir, run } = fixture(t);
  const second = harness(dir, "copilot");
  mkdirSync(second.binDir, { recursive: true });
  writeFileSync(second.agent.command, "fixture", { mode: 0o700 });
  await assert.rejects(
    run(
      "Uninstall harness",
      "2",
      "opencode",
      "Uninstall harness",
      "1",
      "copilot",
      () => {
        renameSync(second.prefix, join(dir, "changed"));
        return "s";
      },
    ),
    /changed|unsafe/i,
  );
  assert.ok(h.installed());
});

for (const pending of [false, true]) {
  test(
    "named uninstall is immediate and reversible, pending removal " + pending,
    async (t) => {
      const { dir, h, run, list } = fixture(t);
      await run("1", "6", "work", "2", "1", "personal", "s");
      const index = join(dir, "profiles/index.json");
      const before = JSON.parse(readFileSync(index, "utf8"));
      const home = list()[0].agent.env.HOME;
      writeFileSync(join(home, "auth"), "fixture");
      const steps = [
        ...(pending ? ["3", "1", "y"] : []),
        "Uninstall harness",
        "1",
      ];
      for (const answer of ["", "y", "opencode"]) {
        const out = await run(...steps, answer, "b");
        assert.match(
          out,
          pending ? /Pending removal: work/ : /Account tags: work, personal/,
        );
        assert.match(
          out,
          /remove.*tags.*now.*backup.*login.*stay.*type remove opencode.*cancelled/is,
        );
        assert.ok(h.installed());
        assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), before);
      }
      const out = await run(...steps, "remove opencode", () => {
        assert.ok(!h.installed());
        assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), []);
        return "b";
      });
      const backup = /Backup: (.*)/.exec(out)?.[1];
      assert.ok(backup);
      const accounts = join(dirname(backup), "accounts.json");
      assert.ok(out.includes(accounts));
      assert.equal(fs.statSync(accounts).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(accounts, "utf8")), before);
      assert.equal(readFileSync(join(home, "auth"), "utf8"), "fixture");
      renameSync(backup, join(h.prefix, "node_modules"));
      writeFileSync(index, readFileSync(accounts));
      assert.equal(list()[0].agent.env.HOME, home);
      assert.equal(readFileSync(h.agent.command, "utf8"), "original");
    },
  );
}

function competingUninstall(
  dir: string,
  file: string,
  selection: string,
  preset: string,
) {
  return childProcess.spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
          import { readFileSync } from "node:fs";
          import { inspectConfig } from "./src/config.ts";
          import { profileMenu } from "./src/profiles.ts";
          const [dataDir, configFile, selection, preset] = process.argv.slice(1);
          const status = inspectConfig(readFileSync(configFile, "utf8"), {
            configFile, baseDir: dataDir, dataDir, env: {},
          });
          const steps = ["4", selection, "remove " + preset, "b"];
          try {
            await profileMenu({ ask: async () => steps.shift() ?? "b" }, status);
          } catch (error) {
            if (!/locked/i.test(error.message)) throw error;
            process.exitCode = 2;
          }
        `,
      dir,
      file,
      selection,
      preset,
    ],
    { timeout: 5000, encoding: "utf8" },
  );
}

test("named uninstall cannot race Go credential exchange", async (t) => {
  const { dir, file, status, run, list, h } = fixture(t);
  await run("1", "6", "work", "s");
  const env = list()[0].agent.env;
  const folder = join(env.XDG_DATA_HOME, "opencode");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const auth = join(folder, "auth.json");
  writeFileSync(auth, "{}", { mode: 0o600 });
  let result: ReturnType<typeof competingUninstall> | undefined;
  const spawn = childProcess.spawnSync;
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (exe: string, args: string[], options: SpawnSyncOptions) => {
      if (exe === "/usr/bin/python3" && args[2].includes("renameat2"))
        result = competingUninstall(dir, file, "1", "opencode");
      return spawn(exe, args, options);
    },
  );
  syncBuiltinESMExports();
  try {
    await openCodeGo(
      status,
      "work",
      env.FIO_PROFILE,
      async (prompt) => (prompt.includes("auth.json") ? "yes" : "fixture"),
      () => {},
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(result?.status, 2);
  assert.ok(h.installed() && list()[0].name === "work");
  assert.ok(JSON.parse(readFileSync(auth, "utf8"))["opencode-go"]);
  await run("Uninstall harness", "1", "remove opencode", "b");
  assert.ok(!h.installed());
});

for (const ordinary of [false, true]) {
  test(
    "named uninstall cannot race " +
      (ordinary ? "a tag save" : "another named uninstall"),
    async (t) => {
      const { dir, file, h, run, list } = fixture(t);
      const other = harness(dir, "copilot");
      mkdirSync(other.binDir, { recursive: true });
      writeFileSync(other.agent.command, "fixture", { mode: 0o700 });
      await run("1", "6", "work", "1", "5", "other", "s");
      const index = join(dir, "profiles/index.json");
      let attempts = 0;
      interceptRename(t, (_, to) => {
        if (to !== index || attempts++) return;
        // Another setup session sees the old rows after our final recheck.
        const result = competingUninstall(dir, file, "1", "copilot");
        assert.equal(result.status, 2, result.stderr);
      });
      if (ordinary) await run("Rename tag", "1", "renamed", "s");
      else await run("Uninstall harness", "2", "remove opencode", "b");
      assert.equal(attempts, 1);
      assert.equal(h.installed(), ordinary);
      assert.ok(other.installed());
      assert.deepEqual(
        JSON.parse(readFileSync(index, "utf8")).map(
          (p: { name: string }) => p.name,
        ),
        ordinary ? ["renamed", "other"] : ["other"],
      );
      // The lock must be gone even though the other session failed.
      await run("Uninstall harness", "1", "remove copilot", "b");
      assert.ok(!other.installed());
      assert.ok(!list().some((p) => p.name === "other"));
    },
  );
}

test("named uninstall keeps unrelated drafts for later Save and allows a fresh install", async (t) => {
  const { dir, h, run, list } = fixture(t);
  const other = harness(dir, "copilot");
  mkdirSync(other.binDir, { recursive: true });
  writeFileSync(other.agent.command, "fixture", { mode: 0o700 });
  await run("1", "6", "work", "1", "5", "other", "s");
  const home = list()[0].agent.env.HOME;
  await run(
    "Rename tag",
    "2",
    "draft",
    "Uninstall harness",
    "2",
    "remove opencode",
    () => {
      assert.ok(!h.installed());
      assert.equal(list()[0].name, "other");
      return "1";
    },
    "6",
    "work",
    "s",
  );
  assert.ok(h.installed());
  assert.equal(list()[0].name, "draft");
  assert.equal(list()[1].name, "work");
  assert.notEqual(list()[1].agent.env.HOME, home);
});

for (const stage of [
  "before",
  "confirmation",
  "move",
  "other account",
  "intermediate link",
]) {
  test("named uninstall protects registered homes at " + stage, async (t) => {
    const { dir, h, run, list } = fixture(t);
    if (stage === "other account") {
      const other = harness(dir, "copilot");
      mkdirSync(other.binDir, { recursive: true });
      writeFileSync(other.agent.command, "fixture", { mode: 0o700 });
      await run("1", "5", "other", "s");
    }
    await run("1", "6", "work", "s");
    const home = list()[0].agent.env.HOME;
    const modules = join(h.prefix, "node_modules");
    const index = join(dir, "profiles/index.json");
    const rows = readFileSync(index, "utf8");
    const login = join(home, "auth");
    writeFileSync(login, "fixture");
    function redirect() {
      const target = join(modules, "account");
      renameSync(home, target);
      symlinkSync(target, home);
    }
    if (stage === "confirmation" || stage === "move") {
      if (stage === "move")
        interceptRename(t, (from) => {
          if (from.endsWith("/node_modules")) redirect();
        });
      await assert.rejects(
        run(
          "Uninstall harness",
          "1",
          () => {
            if (stage === "confirmation") redirect();
            return "remove opencode";
          },
          "b",
        ),
        /unsafe|changed/i,
      );
    } else {
      if (stage === "intermediate link") {
        const bridge = join(modules, "bridge");
        symlinkSync(dir, bridge);
        symlinkSync(bridge, join(home, ".local"));
      } else redirect();
      const out = await run("Uninstall harness", "1", "b", "b");
      assert.match(out, /unsafe/i);
      assert.doesNotMatch(out, /to confirm/);
    }
    assert.ok(h.installed());
    assert.equal(readFileSync(index, "utf8"), rows);
    assert.equal(readFileSync(login, "utf8"), "fixture");
  });
}

test("named uninstall blocks staged profile-only bindings before confirmation", async (t) => {
  const { status, run, list, h } = fixture(t);
  await run("1", "6", "work", "s");
  status.bots[0].agent.env.FIO_PROFILE = list()[0].agent.env.FIO_PROFILE;
  const out = await run("Uninstall harness", "1", "b");
  assert.match(out, /in use/i);
  assert.doesNotMatch(out, /to confirm/);
  assert.ok(h.installed());
});

for (const failure of [
  "commit",
  "registry",
  "lock",
  "config",
  "backup",
  "lost bindings",
]) {
  test("named uninstall rolls back on " + failure, async (t) => {
    const { dir, h, run, file } = fixture(t);
    await run("1", "6", "work", "s");
    const index = join(dir, "profiles/index.json");
    const original = readFileSync(index, "utf8");
    let moved = false;
    interceptRename(t, (from, to) => {
      if (from.endsWith("/node_modules")) {
        moved = true;
        if (failure === "registry") writeFileSync(index, "[]");
        if (failure === "lost bindings")
          fs.unlinkSync(join(dirname(to), "accounts.json"));
        if (failure === "config") fs.appendFileSync(file, "\n");
        if (failure === "lock") mkdirSync(file + ".lock");
      }
      if (failure === "commit" && to.endsWith("/index.json"))
        throw new Error("commit failed");
    });
    if (failure === "backup") {
      const open = fs.openSync;
      const mock = t.mock.method(
        fs,
        "openSync",
        (...args: Parameters<typeof open>) => {
          if (String(args[0]).endsWith("/accounts.json"))
            throw new Error("backup failed");
          return open(...args);
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
    await assert.rejects(
      run("Uninstall harness", "1", "remove opencode", "b"),
      /changed|locked|failed/i,
    );
    assert.equal(moved, failure !== "backup");
    assert.ok(h.installed());
    assert.equal(
      readFileSync(index, "utf8"),
      failure === "registry" ? "[]" : original,
    );
    assert.deepEqual(readdirSync(join(dir, "harnesses")), ["opencode"]);
  });
}

test("named uninstall keeps another pending uninstall and backs up only saved tags", async (t) => {
  const { h, dir, run } = fixture(t);
  const other = harness(dir, "copilot");
  mkdirSync(other.binDir, { recursive: true });
  writeFileSync(other.agent.command, "fixture", { mode: 0o700 });
  await run("1", "6", "work", "s");
  const index = join(dir, "profiles/index.json");
  let original = JSON.parse(readFileSync(index, "utf8"));
  const out = await run(
    "Uninstall harness",
    "1",
    "copilot",
    "Rename tag",
    "1",
    "draft",
    "2",
    "1",
    "staged",
    () => {
      const published = JSON.parse(readFileSync(index, "utf8"));
      assert.deepEqual(published.slice(0, 1), original);
      assert.equal(published[1].name, "staged");
      original = published;
      return "Uninstall harness";
    },
    "2",
    "remove opencode",
    () => {
      assert.ok(!h.installed() && other.installed());
      return "s";
    },
  );
  assert.match(
    out,
    /Account tags: draft, staged.*Saved as: work.*Type remove opencode/s,
  );
  assert.ok(!other.installed());
  const path = /Removed tags: (.*)/.exec(out)?.[1];
  assert.ok(path);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
  assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), []);
});

for (const change of ["stale config", "same rows", "persisted HOME"]) {
  test("named uninstall rechecks " + change, async (t) => {
    const { dir, h, file, run, list } = fixture(t);
    await run("1", "6", "work", "s");
    const index = join(dir, "profiles/index.json");
    if (change === "stale config") {
      fs.appendFileSync(file, "\n");
      await assert.rejects(
        run("Uninstall harness", "1", "remove opencode", "b"),
        /config changed/i,
      );
    } else if (change === "same rows") {
      await assert.rejects(
        run(
          "Uninstall harness",
          "1",
          () => {
            fs.appendFileSync(index, " ");
            return "remove opencode";
          },
          "b",
        ),
        /profiles changed/i,
      );
    } else {
      const data = JSON.parse(readFileSync(file, "utf8"));
      data.bots[0].agent.env = { HOME: list()[0].agent.env.HOME };
      writeFileSync(file, JSON.stringify(data));
      const out = await run("Uninstall harness", "1", "b");
      assert.match(out, /in use by: coder/i);
      assert.doesNotMatch(out, /to confirm/);
    }
    assert.ok(h.installed());
    assert.equal(list()[0].name, "work");
  });
}

test("uninstall permits a private Codex credential link only outside harnesses", async (t) => {
  const { dir, h, run } = fixture(t);
  await run("1", "6", "work", "s");
  const index = join(dir, "profiles/index.json");
  const other = {
    id: "12345678-1234-1234-1234-123456789012",
    preset: "codex",
    name: "other",
  };
  const rows = JSON.parse(readFileSync(index, "utf8"));
  writeFileSync(index, JSON.stringify([...rows, other]));
  const login = join(dir, "profiles", other.id, ".codex/auth.json");
  mkdirSync(dirname(login), { recursive: true });
  const target = join(dir, "private.json");
  writeFileSync(target, "fixture", { mode: 0o600 });
  const bridge = join(h.prefix, "node_modules", "bridge");
  symlinkSync(target, bridge);
  symlinkSync(bridge, login);
  assert.match(await run("Uninstall harness", "1", "b"), /unsafe/i);
  assert.ok(h.installed());
  fs.unlinkSync(login);
  symlinkSync(target, login);
  await run("Uninstall harness", "1", "remove opencode", "b");
  assert.ok(!h.installed());
  assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), [other]);
  assert.equal(readFileSync(login, "utf8"), "fixture");
});

for (const [preset, path] of [
  ["codex", ".codex/auth.json"],
  ["claude", ".claude/.credentials.json"],
  ["agy", ".gemini/antigravity-cli/credentials.json"],
  ["devin", ".local/share/devin/credentials.toml"],
  ["gemini", ".gemini/oauth_creds.json"],
  ["copilot", ".copilot/config.json"],
  ["pi", ".pi/agent/auth.json"],
]) {
  for (const timing of ["before", "during"])
    test(
      "uninstall protects linked " +
        preset +
        " credentials " +
        timing +
        " the move",
      async (t) => {
        const { dir, h, run } = fixture(t);
        await run("1", "6", "work", "s");
        const index = join(dir, "profiles/index.json");
        const id = "12345678-1234-1234-1234-123456789012";
        const rows = [
          ...JSON.parse(readFileSync(index, "utf8")),
          { id, preset, name: "other" },
        ];
        writeFileSync(index, JSON.stringify(rows));
        const login = join(dir, "profiles", id, path);
        mkdirSync(dirname(login), { recursive: true });
        const target = join(h.prefix, "node_modules", "login");
        writeFileSync(target, "fixture");
        if (timing === "before") {
          symlinkSync(target, login);
          const out = await run("Uninstall harness", "1", "b", "b");
          assert.match(out, /unsafe/i);
          assert.doesNotMatch(out, /to confirm/);
        } else {
          interceptRename(t, (from) => {
            if (from.endsWith("/node_modules")) symlinkSync(target, login);
          });
          await assert.rejects(
            run("Uninstall harness", "1", "remove opencode", "b"),
            /unsafe/i,
          );
        }
        assert.ok(h.installed());
        assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), rows);
        assert.ok(readFileSync(login, "utf8") === "fixture");
      },
    );
}

for (const change of [
  "symlink",
  "replacement",
  "permissions",
  "contents",
  "at rename",
]) {
  test(
    "named uninstall rejects a changed staged registry " + change,
    async (t) => {
      const { dir, h, run } = fixture(t);
      await run("1", "6", "work", "s");
      const root = join(dir, "profiles");
      const index = join(root, "index.json");
      const original = readFileSync(index, "utf8");
      const outside = join(dir, "outside");
      writeFileSync(outside, "unrelated");
      let injected = false;
      let published = false;
      if (change === "at rename") {
        // Recovery must not depend on space for another copy after publication.
        const write = fs.writeFileSync;
        const mock = t.mock.method(
          fs,
          "writeFileSync",
          (...args: Parameters<typeof write>) => {
            if (published) throw new Error("No space left");
            write(...args);
          },
        );
        syncBuiltinESMExports();
        t.after(() => {
          mock.mock.restore();
          syncBuiltinESMExports();
        });
      }
      interceptRename(t, (from, to) => {
        if (to === index) published = true;
        if (
          injected ||
          (change === "at rename"
            ? to !== index
            : !from.endsWith("/node_modules"))
        )
          return;
        const tmp = join(
          root,
          readdirSync(root).find((name) => name.endsWith(".tmp"))!,
        );
        injected = true;
        if (change === "permissions") fs.chmodSync(tmp, 0o644);
        else if (change === "contents") writeFileSync(tmp, " {}");
        else {
          const saved = join(root, "saved");
          fs.renameSync(tmp, saved);
          if (change === "replacement")
            writeFileSync(tmp, readFileSync(saved), { mode: 0o600 });
          else symlinkSync(outside, tmp);
        }
      });
      await assert.rejects(
        run("Uninstall harness", "1", "remove opencode", "b"),
        /unsafe|changed/i,
      );
      assert.ok(injected);
      assert.equal(published, change === "at rename");
      assert.ok(h.installed());
      assert.ok(fs.lstatSync(index).isFile());
      assert.equal(readFileSync(index, "utf8"), original);
      assert.equal(readFileSync(outside, "utf8"), "unrelated");
      assert.deepEqual(readdirSync(join(dir, "harnesses")), ["opencode"]);
    },
  );
}

test("Antigravity uninstall moves only its managed binary tree and keeps the account home", async (t) => {
  const { dir, run, h } = fixture(t);
  const agy = harness(dir, "agy");
  mkdirSync(agy.binDir, { recursive: true });
  writeFileSync(agy.agent.command, "binary", { mode: 0o700 });
  await run("1", "1", "office", "s");
  const index = join(dir, "profiles/index.json");
  const [profile] = JSON.parse(readFileSync(index, "utf8"));
  assert.equal(profile.preset, "agy");
  const state = join(dir, "profiles", profile.id, ".gemini");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "keep"), "untouched");
  await run("Uninstall harness", "1", "remove agy", "b");
  assert.equal(agy.installed(), false);
  assert.equal(h.installed(), true);
  assert.equal(readFileSync(join(state, "keep"), "utf8"), "untouched");
  assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), []);
});

test("Devin CLI uninstall moves only its managed binary tree and keeps the account home", async (t) => {
  const { dir, run, h } = fixture(t);
  const devin = harness(dir, "devin");
  mkdirSync(devin.binDir, { recursive: true });
  writeFileSync(devin.agent.command, "binary", { mode: 0o700 });
  await run("1", "4", "office", "s");
  const index = join(dir, "profiles/index.json");
  const [profile] = JSON.parse(readFileSync(index, "utf8"));
  assert.equal(profile.preset, "devin");
  const state = join(dir, "profiles", profile.id, ".local/share/devin");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "credentials.toml"), "untouched");
  await run("Uninstall harness", "1", "remove devin", "b");
  assert.equal(devin.installed(), false);
  assert.equal(h.installed(), true);
  assert.equal(
    readFileSync(join(state, "credentials.toml"), "utf8"),
    "untouched",
  );
  assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), []);
});
