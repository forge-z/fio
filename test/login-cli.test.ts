import assert from "node:assert/strict";
import childProcess, {
  spawnSync,
  type SpawnSyncOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  openSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { PRESETS } from "../src/harnesses.js";
import { openCodeGo, OpenCodeGoError } from "../src/profile-login.js";
import { setupCli } from "./setup-cli.js";

const python = spawnSync("python3", ["-c", "import pty, termios"], {
  stdio: "ignore",
});
const ptyTest = {
  skip: python.status !== 0 && "requires python3 and POSIX pty",
};
const goSkip =
  (process.platform !== "linux" || !existsSync("/proc/self/fd")) &&
  "requires Linux procfs";
const goPtyTest = { skip: ptyTest.skip || goSkip };

// Wait for each prompt before sending input, just as a terminal user would.
const driver = String.raw`
import errno, json, os, pty, secrets, select, sys, termios, time, uuid
from pathlib import Path
os.environ["PATH"] = os.environ["HOME"]
steps = json.loads(sys.argv[1])
pid, fd = pty.fork()
if not pid:
    os.execv(sys.argv[2], sys.argv[2:])
try:
    pending = b""
    secret = next((r for _,r in steps if r.startswith("@go")), None)
    if secret:
        key = secrets.token_hex(32)
        output = b""
    initial = termios.tcgetattr(fd)
    interrupted = False
    while True:
        assert select.select([fd], [], [], 4)[0], steps
        try:
            chunk = os.read(fd, 4096)
        except OSError as e:
            if e.errno == errno.EIO: break
            raise
        if not chunk: break
        if secret: output += chunk
        else: os.write(1, chunk)
        pending += chunk
        if steps and steps[0][0].encode() in pending:
            prompt, reply = steps.pop(0)
            if prompt == "Fake login> ":
                assert termios.tcgetattr(fd)[3] & termios.ICANON
            config = Path("project/fio.yaml")
            if reply in ("@config-1", "@go-config", "@reserve-create", "@reserve-login"):
                config.write_text("bots: []\nretired_bots: [{name: old, paths: [data/profiles]}]\n")
            if reply == "@reserve-create": reply = "1\n2\n1\nnew\nb\nb\nb"
            if reply == "@reserve-login": reply = "1\n4\n1\n1\n\nb\nb"
            if reply in ("@lock-2", "@go-lock"):
                Path("project/fio.yaml.lock").touch()
            if reply in ("@config-1", "@lock-2"):
                reply = reply[-1]
            if reply.startswith("@go"):
                assert not termios.tcgetattr(fd)[3] & termios.ECHO
                index = Path("project/data/profiles/index.json")
                row = json.loads(index.read_text())[-1]
                home = index.parent / row["id"]
                folder = home / ".local/share/opencode"
                auth = folder / "auth.json"
                if reply == "@go-id":
                    row["id"] = str(uuid.uuid4())
                    (index.parent / row["id"]).mkdir()
                    index.write_text(json.dumps([row]))
                if reply == "@go-preset":
                    row["preset"] = "pi"
                    index.write_text(json.dumps([row]))
                if reply == "@go-home":
                    home.rename("old")
                    home.mkdir(mode=0o700)
                if reply == "@go-link":
                    Path("outside").mkdir()
                    (home / ".local").symlink_to(Path("outside").resolve())
                if reply in ("@go-existing", "@go-writable"):
                    for directory in (folder.parent.parent, folder.parent, folder):
                        directory.mkdir(mode=0o700)
                if reply == "@go-existing":
                    auth.write_text("{}")
                if reply == "@go-writable":
                    folder.chmod(0o770)
                paste = b"\x1b[200~" + key.encode() + b"\x1b[201~"
                if reply == "@go-buffered": paste = b"1\r" + paste
                if reply.startswith("@go-confirm") or reply in ("@go-remove", "@go-uninstall"):
                    prefix = b"1\ryes\r" if reply == "@go-confirm-replace" else b"1\r"
                    if reply in ("@go-remove", "@go-uninstall"): prefix = b""
                    if reply == "@go-confirm-split":
                        os.write(fd, prefix + b"\x1b[200~wrong\r")
                        time.sleep(.05)
                        prefix = b""
                        paste = key.encode() + b"\x1b[201~"
                    if reply == "@go-confirm-long":
                        paste += b"x" * (4092 - len(paste))
                    # The trailing lines must never become Rename tag input.
                    os.write(fd, prefix + paste + b"\r5\r1\r" + key[:32].encode() + b"\r")
                    pending = b""
                    continue
                if reply in ("@go-cancel", "@go-cancel-paste"):
                    assert [p["name"] for p in json.loads(index.read_text())] == ["My work", "new"]
                    if reply == "@go-cancel-paste":
                        os.write(fd, b"1\r" + key.encode() + b"\x03s\r")
                    else:
                        os.write(fd, key.encode() + b"x\x7f\x1b[D")
                        time.sleep(.05)
                        os.write(fd, b"\x03")
                else:
                    os.write(fd, paste + (b"\x03" if reply == "@go-stop" else b"\r"))
            elif reply == "@cancel":
                os.write(fd, b"2\x03")
            elif reply == "@interrupt":
                os.write(fd, b"\x03")
                interrupted = True
            else:
                os.write(fd, (reply + "\n").encode())
            if prompt == "Harness (Enter keeps current): " and reply == "":
                for _ in range(200):
                    if os.path.exists("work/started"): break
                    time.sleep(.01)
                assert os.path.exists("work/started")
                os.write(fd, b"\x03")
                interrupted = True
            pending = b""
    _, status = os.waitpid(pid, 0)
    assert not steps, steps
    if secret:
        assert termios.tcgetattr(fd) == initial
        assert all(key[i:i+8].encode() not in output for i in range(0,64,8))
        assert b"Fake login>" not in output and not list(Path(".").rglob("result"))
        assert key not in index.read_text()
        assert config.exists() == (secret == "@go-config")
        if config.exists(): assert key not in config.read_text()
        if secret.startswith("@go-cancel"):
            assert b"Invalid choice" not in output and b"Setup cancelled" not in output
        files = list(Path(".").rglob("auth.json"))
        if secret in ("@go", "@go-buffered"):
            assert files == [auth] and list(folder.iterdir()) == [auth]
            assert auth.stat().st_mode & 0o777 == 0o600 and auth.stat().st_nlink == 1
            assert json.loads(auth.read_text()) == {"opencode-go":{"type":"api","key":key}}
            assert b"saved locally" in output and b"not validated" in output
            assert b"Signed in" not in output
        elif secret in ("@go-remove", "@go-uninstall"):
            assert b"Rename staged" not in output and b"Save to rename" not in output and b"cancelled" in output
        elif secret.startswith("@go-confirm"):
            assert b"Type yes to confirm" in output
            assert (b"Type replace to confirm" in output) == (secret == "@go-confirm-replace")
            assert b"Rename staged" not in output and b"Save to rename" not in output
            assert list(folder.iterdir()) == [auth] and auth.read_text() == '{"opencode-go":{}}'
        elif secret == "@go-existing":
            assert files == [auth] and auth.read_text() == "{}" and list(folder.iterdir()) == [auth]
        else:
            assert not files
        if secret not in ("@go", "@go-buffered"):
            assert b"saved locally" not in output
    if interrupted:
        assert termios.tcgetattr(fd) == initial
        print("terminal-restored")
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    os.close(fd)
`;

function fixture(t: TestContext, preset = "codex", dataDir = "data") {
  const root = mkdtempSync(join(tmpdir(), "fio-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "project", "fio.yaml");
  const dir = join(root, "project", dataDir);
  const bin = join(dir, "harnesses", preset, "node_modules", ".bin");
  const id = "12345678-1234-1234-1234-123456789012";
  const home = join(dir, "profiles", id);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(dir, "profiles", "index.json"),
    JSON.stringify([{ name: "My work", id, preset }]),
    { mode: 0o600 },
  );
  writeFileSync(join(bin, PRESETS[preset].bin), "#!/bin/sh\nexit 55\n", {
    mode: 0o700,
  });
  writeFileSync(
    join(bin, PRESETS[preset].cli ?? preset),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.env.CODEX_HOME &&
    !fs.statSync(process.env.CODEX_HOME, {throwIfNoEntry:false})?.isDirectory()) {
  fs.writeSync(2, "CODEX_HOME does not exist\\n");
  process.exit(1);
}
if (process.argv.slice(2).join(" ") === "auth status") {
  const loggedIn = fs.existsSync("result");
  fs.writeSync(1, JSON.stringify({loggedIn, email:"fake-secret"}));
  process.exit(loggedIn ? 0 : 1);
}
if (process.argv.slice(2).join(" ") === "login status") {
  const loggedIn = fs.existsSync("result");
  fs.writeSync(2, loggedIn ? "Logged in using an API key - fake-secret" : "Not logged in");
  process.exit(loggedIn ? 0 : 1);
}
process.stdout.write("Fake login> ");
const buf = Buffer.alloc(100);
const answer = buf.toString("utf8",0,fs.readSync(0,buf)).trim();
fs.writeFileSync("result",JSON.stringify({
  answer, tty:[process.stdin.isTTY,process.stdout.isTTY,process.stderr.isTTY],
  argv:process.argv.slice(1), cwd:process.cwd(), env:process.env
}));
if (answer === "fail") process.exit(12);
`,
    { mode: 0o700 },
  );
  const env = {
    PATH: root,
    HOME: root,
    TMPDIR: root,
    TERM: "xterm",
    TSX_DISABLE_CACHE: "1",
    FIO_CONFIG: config,
    OPENAI_API_KEY: "synthetic",
    TELEGRAM_BOT_TOKEN: "synthetic",
  };
  function run(args: string[], steps?: string[][]) {
    const command = [
      process.execPath,
      "--import",
      import.meta.resolve("tsx"),
      resolve("src/main.ts"),
      ...args,
    ];
    const [exe, ...argv] = steps
      ? ["python3", "-c", driver, JSON.stringify(steps), ...command]
      : command;
    const path = join(root, "output");
    const fd = openSync(path, "w");
    try {
      const result = spawnSync(exe, argv, {
        env: steps ? { ...env, PATH: process.env.PATH } : env,
        cwd: root,
        stdio: ["ignore", fd, fd],
        timeout: 12000,
      });
      assert.ifError(result.error);
      return { status: result.status, output: readFileSync(path, "utf8") };
    } finally {
      closeSync(fd);
    }
  }
  return {
    run,
    dir,
    read: () => JSON.parse(readFileSync(join(home, "result"), "utf8")),
    env,
    bin,
    home,
    id,
    config,
  };
}

function missingOpenCode(t: TestContext, install = "") {
  const { dir, run, env, bin, id } = fixture(t, "opencode");
  const index = join(dir, "profiles/index.json");
  writeFileSync(index, "[]");
  renameSync(join(bin, "opencode"), join(env.HOME, "provider"));
  writeFileSync(
    join(env.HOME, "npm"),
    `#!${process.execPath}
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.deepEqual(process.argv.slice(2), ["install","--prefix",${JSON.stringify(join(dir, "harnesses/opencode"))},"--no-audit","--no-fund","--save-exact",...${JSON.stringify(PRESETS.opencode.packages)}]);
fs.appendFileSync("calls", "npm\\n");
${install}
fs.copyFileSync("provider", ${JSON.stringify(join(bin, "opencode"))});
`,
    { mode: 0o700 },
  );
  return { dir, run, index, id, calls: join(env.HOME, "calls") };
}

const newOpenCode = [
  ["Choice: ", "1"],
  ["Choice: ", "1"],
  ["Harness number: ", "6"],
  ["Account tag [opencode]: ", ""],
];
const native = ["OpenCode login method: ", "2"];
const go = ["OpenCode login method: ", "1"];
const keyPrompt = "OpenCode Go API key (hidden, Enter to cancel): ";
const back = [
  ["Choice: ", "b"],
  ["Choice: ", "s"],
];

test(
  "New and Add account save before login, refresh and allow retry without reinstall",
  ptyTest,
  (t) => {
    const { run, index, dir, calls } = missingOpenCode(t);
    const result = run(
      ["setup"],
      [
        ...newOpenCode,
        native,
        ["Fake login> ", "fail"],

        ["Choice: ", "2"],
        ["Harness number: ", "1"],
        ["Account tag: ", "personal"],
        native,
        ["Fake login> ", "second"],
        ...back,
      ],
    );
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Retry with: fio login opencode/);
    const retry = run(
      ["login", "opencode"],
      [native, ["Fake login> ", "retry"]],
    );
    assert.equal(retry.status, 0, retry.output);
    assert.match(
      result.output,
      /Could not complete login.*Harnesses\s+• OpenCode · opencode/s,
    );
    assert.match(
      result.output,
      /Fake login> second.*Harnesses.*- opencode.*- personal/s,
    );
    assert.equal(readFileSync(calls, "utf8"), "npm\n");
    const rows = JSON.parse(readFileSync(index, "utf8"));
    assert.equal(rows.length, 2);
    for (const [i, name] of ["opencode", "personal"].entries()) {
      const { id } = rows[i];
      assert.equal(rows[i].name, name);
      const home = join(dir, "profiles", id);
      const login = JSON.parse(readFileSync(join(home, "result"), "utf8"));
      assert.equal(login.answer, i ? "second" : "retry");
      assert.equal(login.env.FIO_PROFILE, id);
      assert.equal(login.cwd, home);
    }
  },
);

test(
  "New explains Enter before the tag and /b cancels without installing",
  ptyTest,
  (t) => {
    const { run, index, calls } = missingOpenCode(t);
    const result = run(
      ["setup"],
      [
        ...newOpenCode.slice(0, -1),
        ["Account tag [opencode]: ", "/b"],
        ...back,
      ],
    );
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /Enter.*tag.*install.*if needed.*save.*account.*now.*Login starts.*\/b.*Cancel.*Account tag \[opencode\]/is,
    );
    assert.doesNotMatch(result.output, /Fake login>|Installation failed/);
    assert.ok(!existsSync(calls));
    assert.equal(readFileSync(index, "utf8"), "[]");
  },
);

test(
  "New leaves no account or draft after failed installation",
  ptyTest,
  (t) => {
    const { run, index, calls, dir, id } = missingOpenCode(
      t,
      "process.exit(1);",
    );
    const result = run(
      ["setup"],
      [...newOpenCode, ["Choice: ", "s"], ["Choice: ", "s"]],
    );
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /Installation failed.*Harnesses.*No harnesses installed/s,
    );
    assert.doesNotMatch(result.output, /Fake login>|fio login/);
    assert.equal(readFileSync(calls, "utf8"), "npm\n");
    assert.equal(readFileSync(index, "utf8"), "[]");
    assert.deepEqual(readdirSync(join(dir, "profiles")).sort(), [
      id,
      "index.json",
    ]);
  },
);

test("New refuses an index changed by installation", ptyTest, (t) => {
  const other = JSON.stringify([
    {
      name: "other",
      id: "11111111-1111-1111-1111-111111111111",
      preset: "opencode",
    },
  ]);
  const { run, index } = missingOpenCode(
    t,
    `fs.writeFileSync("project/data/profiles/index.json", '${other}');`,
  );
  const result = run(["setup"], newOpenCode);
  assert.match(result.output, /Profiles changed/);
  assert.doesNotMatch(result.output, /Fake login>/);
  assert.equal(readFileSync(index, "utf8"), other);
});

test(
  "Add account reserves saved and pending tags and leaves unrelated edits pending",
  ptyTest,
  (t) => {
    const { dir, run, id } = fixture(t, "opencode");
    const index = join(dir, "profiles/index.json");
    const gemini = join(dir, "harnesses/gemini/node_modules/.bin");
    const uninstall: string[][] = [];
    if (process.platform === "linux") {
      mkdirSync(gemini, { recursive: true });
      writeFileSync(join(gemini, "gemini"), "#!/bin/sh\nexit 1\n", {
        mode: 0o700,
      });
      uninstall.push(
        ["Choice: ", "5"],
        ["Harness number: ", "1"],
        ["Type gemini to confirm: ", "gemini"],
      );
    }
    const original = [
      { name: "work", preset: "opencode", id },
      {
        name: "old",
        preset: "opencode",
        id: "11111111-1111-1111-1111-111111111111",
      },
    ];
    writeFileSync(index, JSON.stringify(original));
    const result = run(
      ["setup"],
      [
        ["Choice: ", "1"],
        ...uninstall,
        ["Choice: ", "4"],
        ["Account number: ", "1"],
        ["Account tag [work]: ", "draft"],
        ["Choice: ", "3"],
        ["Account number: ", "2"],
        ['"old"? (y/N) [n]: ', "y"],
        ["Choice: ", "2"],
        ["Harness number: ", "1"],
        ["Account tag: ", "WORK"],
        ["Account tag: ", "Old"],
        ["Account tag: ", "DRAFT"],
        ["Account tag: ", "new"],
        native,
        ["Fake login> ", "ok"],
        ...back,
      ],
    );
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Fake login> ok.*Harnesses.*- draft\s+- new/s);
    if (uninstall.length) {
      assert.match(
        result.output,
        /Fake login> ok.*Gemini CLI · uninstall pending/s,
      );
      assert.ok(existsSync(join(gemini, "gemini")));
    }
    const rows = JSON.parse(readFileSync(index, "utf8"));
    assert.deepEqual(rows.slice(0, 2), original);
    assert.equal(rows.length, 3);
    assert.equal(rows[2].name, "new");
  },
);

test(
  "setup gives the saved profile a cooked terminal and resumes its menus",
  ptyTest,
  (t) => {
    const { run, dir } = fixture(t);
    const result = run(
      ["setup"],
      [
        ["Choice: ", "1"],
        ["Choice: ", "2"],
        ["Harness number: ", "1"],
        ["Account tag: ", "extra"],
        ["Fake login> ", "hello"],
        ...back,
      ],
    );
    assert.equal(result.status, 0, result.output);
    const rows = JSON.parse(
      readFileSync(join(dir, "profiles/index.json"), "utf8"),
    );
    assert.equal(rows[1].name, "extra");
    assert.equal(
      JSON.parse(
        readFileSync(join(dir, "profiles", rows[1].id, "result"), "utf8"),
      ).answer,
      "hello",
    );

    assert.match(result.output, /Signed out.*Fake login> .*Signed in/s);
    assert.doesNotMatch(
      result.output,
      /fake-secret|Not logged in|Logged in using/,
    );
  },
);

test("help advertises login and invalid arguments never reach a provider", (t) => {
  const { run } = fixture(t);
  const usage = /fio login <profile> \[--config fio.yaml\]/;
  assert.match(run(["--help"]).output, usage);
  for (const args of [
    [],
    ["--bogus"],
    ["My work", "extra"],
    ["My work", "--config"],
    ["My work", "--config", "--bad"],
  ]) {
    const result = run(["login", ...args]);
    assert.equal(result.status, 1);
    assert.match(result.output, usage);
  }
});

test("top-level help is concise while scripted setup commands still work", (t) => {
  const { run, config } = fixture(t);
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.output);
  for (const alias of [[], ["help"], ["-h"]]) {
    const res = run(alias);
    assert.equal(res.status, 0, res.output);
    assert.equal(res.output, help.output);
  }
  assert.match(
    help.output,
    /fio setup \[--config fio\.yaml\].*harnesses, bots, and search & extract/i,
  );
  assert.match(help.output, /fio login <profile> \[--config fio\.yaml\]/);
  assert.match(help.output, /fio run \[--config fio\.yaml\]/);
  assert.match(help.output, /fio chat --bot <name> \[--config fio\.yaml\]/);
  assert.match(help.output, /fio telemetry --bot <name> \[--hours N\]/);
  assert.match(help.output, /fio check-whatsapp --bot <name>/);
  assert.match(help.output, /Scripted setup: fio setup agent \| mcp/);
  assert.match(help.output, /\bfio setup web\b/);
  assert.doesNotMatch(
    help.output,
    /--add <id>|--bearer-env|--header-env|--model <id>|--effort <id>/,
  );
  assert.ok(
    help.output.trim().split("\n").length <= 12,
    `Expected concise help, got:\n${help.output}`,
  );
  writeFileSync(
    config,
    "bots: [{name: demo, channel: {type: console}, agent: {command: example}}]",
  );
  const mcp = run(["setup", "mcp", "--bot", "demo", "--list"]);
  assert.equal(mcp.status, 0, mcp.output);
});

test(
  "login before bot setup runs the private CLI in the saved home",
  ptyTest,
  (t) => {
    const { run, env, read, home, id, bin, config } = fixture(t);
    env.FIO_CONFIG = "ignored.yaml";
    const result = run(
      ["login", "My work", "--config", config],
      [["Fake login> ", "hello"]],
    );
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(read(), {
      answer: "hello",
      tty: [true, true, true],
      argv: [join(bin, "codex"), "login", "--device-auth"],
      cwd: home,
      env: {
        TERM: "xterm",
        PATH: bin + ":" + env.PATH,
        HOME: home,
        FIO_PROFILE: id,
        CODEX_HOME: join(home, ".codex"),
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local/share"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local/state"),
      },
    });
  },
);

test("Pi explains /login and reports provider failure", ptyTest, (t) => {
  const { run, env, config, read, bin } = fixture(t, "pi", "relative-data");
  Object.assign(env, { FIO_DATA_DIR: "relative-data" });
  writeFileSync(
    config,
    "bots: [{name: demo, channel: {type: console}, agent: {command: example}}]",
  );
  const result = run(["login", "My work"], [["Fake login> ", "fail"]]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\/login/);
  assert.match(result.output, /exit code 12/);
  assert.deepEqual(read().argv, [join(bin, "pi")]);
});

test("login fails safely without a terminal or with malformed YAML", (t) => {
  const { run, config } = fixture(t);
  const result = run(["login", "My work"]);
  assert.equal(result.status, 1);
  assert.match(result.output, /interactive terminal/);
  writeFileSync(config, "bots: [synthetic-secret");
  const broken = run(["login", "My work"]);
  assert.equal(broken.status, 1);
  assert.match(broken.output, /config/i);
  assert.doesNotMatch(broken.output, /synthetic-secret/);
});

test("piped first setup retains the default Pi login instructions", (t) => {
  const { env, dir, config } = fixture(t, "pimcp");
  const result = setupCli(
    env.HOME,
    "pimcp\ny\nconsole\n",
    env,
    false,
    dir,
    config,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /pi \(use \/login in the CLI and select a provider\)/,
  );
  assert.doesNotMatch(result.stdout, /Fake login>/);
});

test(
  "Claude CLI retries and menu status sign in to two existing homes without changing the registry",
  ptyTest,
  (t) => {
    const { run, dir, home, id, read, bin } = fixture(t, "claude");
    const secondId = "22222222-2222-2222-2222-222222222222";
    const personal = join(dir, "profiles", secondId);
    mkdirSync(personal);
    const registry = join(dir, "profiles", "index.json");
    const original = JSON.stringify([
      { name: "My work", id, preset: "claude" },
      { name: "personal", id: secondId, preset: "claude" },
    ]);
    writeFileSync(registry, original);
    const cli = run(["login", "My work"], [["Fake login> ", "first"]]);
    assert.equal(cli.status, 0, cli.output);
    const before = run(["setup"], [["Choice: ", "1"], ...back]);
    const secondRun = run(["login", "personal"], [["Fake login> ", "second"]]);
    const after = run(["setup"], [["Choice: ", "1"], ...back]);
    for (const x of [before, secondRun, after])
      assert.equal(x.status, 0, x.output);
    const menu = { output: before.output + secondRun.output + after.output };

    assert.match(
      menu.output,
      /My work .*Signed in.*personal .*Signed out.*Fake login> .*personal .*Signed in/s,
    );
    assert.doesNotMatch(menu.output, /loggedIn|fake-secret/);
    const second = JSON.parse(readFileSync(join(personal, "result"), "utf8"));
    for (const [result, cwd, answer] of [
      [read(), home, "first"],
      [second, personal, "second"],
    ] as const) {
      assert.equal(result.answer, answer);
      assert.deepEqual(result.argv, [join(bin, "claude"), "auth", "login"]);
      assert.equal(result.cwd, cwd);
      assert.equal(result.env.HOME, cwd);
      assert.equal(result.env.CLAUDE_CONFIG_DIR, join(cwd, ".claude"));
    }
    assert.equal(readFileSync(registry, "utf8"), original);
  },
);

test(
  "failed menu login returns control without suggesting the new login succeeded",
  ptyTest,
  (t) => {
    const { run } = fixture(t);
    const result = run(
      ["setup"],
      [
        ["Choice: ", "1"],
        ["Choice: ", "2"],
        ["Harness number: ", "1"],
        ["Account tag: ", "broken"],
        ["Fake login> ", "fail"],
        ...back,
      ],
    );
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Could not complete login.*Fio setup/s);
    assert.doesNotMatch(result.output, /Signed in|fake-secret/);
  },
);

test(
  "Ctrl+C during ACP initialize stops discovery and restores the terminal",
  ptyTest,
  (t) => {
    const { run, config, env } = fixture(t);
    const command = join(env.HOME, "slow");
    mkdirSync(join(env.HOME, "work"));
    writeFileSync(
      command,
      `#!${process.execPath}
const fs=require("node:fs");
process.on("SIGTERM",()=>{fs.writeFileSync("result","cancelled");process.exit()})
setTimeout(()=>{fs.writeFileSync("result","finished");process.exit()},2200)
fs.writeFileSync("started","")
`,
      { mode: 0o700 },
    );
    writeFileSync(
      config,
      JSON.stringify({
        bots: [
          {
            name: "coder",
            channel: { type: "console" },
            agent: { command, cwd: join(env.HOME, "work") },
          },
        ],
      }),
    );
    const result = run(
      ["setup"],
      [
        ["Choice: ", "2"],
        ["Choice: ", "2"],
        ["Bot number: ", "1"],
        ["Choice: ", "1"],
        ["Harness (Enter keeps current): ", ""],
      ],
    );
    assert.equal(
      readFileSync(join(env.HOME, "work", "result"), "utf8"),
      "cancelled",
      result.output,
    );
    assert.match(result.output, /Setup cancelled/);
    assert.match(result.output, /^terminal-restored$/m);
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.output, /Cannot inspect/);
  },
);

test(
  "OpenCode login announces the interactive handoff and cancel key",
  ptyTest,
  (t) => {
    const { run, read } = fixture(t, "opencode");
    const result = run(["login", "My work"], [native, ["Fake login> ", ""]]);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(read().argv.slice(1), ["auth", "login"]);
    assert.match(
      result.output,
      /1 - OpenCode Go.*2 - Native OpenCode login.*Ctrl\+C.*Fake login>/s,
    );
  },
);

for (const route of ["cli", "menu"]) {
  test(
    route + " offers a fresh saved OpenCode account only by explicit opt-in",
    ptyTest,
    (t) => {
      const { dir, run, home, id, bin } = fixture(t, "opencode");
      const index = join(dir, "profiles/index.json");
      writeFileSync(index, "[]");
      writeFileSync(join(home, "auth"), "old");
      const cli = route === "cli";
      const args = cli ? ["login", "OpenCode"] : ["setup"];
      const start = cli
        ? [["Choice: ", "1"]]
        : [
            ["Choice: ", "1"],
            ["Choice: ", "2"],
            ["Harness number: ", "1"],
          ];
      const tag = ["Account tag [opencode]: ", "My work"];
      const end = cli
        ? []
        : [
            ["Choice: ", "b"],
            ["Choice: ", "s"],
          ];
      const cancel = run(
        args,
        cli
          ? [...start, tag, ["Choice: ", ""], ...end]
          : [...start, [tag[0], "/b"], ...end],
      );
      assert.match(cancel.output, /OpenCode · installed, no named account/);
      assert.match(cancel.output, /Add account/);
      assert.equal(cancel.status, 0, cancel.output);
      assert.doesNotMatch(cancel.output, /Fake login>/);
      assert.equal(readFileSync(index, "utf8"), "[]");
      const saved = run(args, [
        ...start,
        tag,
        ...(cli ? [["Choice: ", "s"]] : []),
        native,
        ["Fake login> ", "ok"],
        ...(cli ? [] : back),
      ]);
      assert.equal(saved.status, 0, saved.output);
      assert.doesNotMatch(saved.output, /install via npm/);
      const rows = JSON.parse(readFileSync(index, "utf8"));
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.equal(row.name, "My work");
      assert.equal(row.preset, "opencode");
      assert.notEqual(row.id, id);
      const fresh = join(dir, "profiles", row.id);
      const result = JSON.parse(readFileSync(join(fresh, "result"), "utf8"));
      assert.deepEqual(result.argv, [join(bin, "opencode"), "auth", "login"]);
      assert.equal(result.cwd, fresh);
      assert.equal(result.env.HOME, fresh);
      assert.equal(result.env.FIO_PROFILE, row.id);
      assert.equal(result.env.XDG_DATA_HOME, join(fresh, ".local/share"));
      assert.equal(result.env.OPENAI_API_KEY, undefined);
      assert.equal(readFileSync(join(home, "auth"), "utf8"), "old");
      const retry = run(
        ["login", "My work"],
        [native, ["Fake login> ", "again"]],
      );
      assert.equal(retry.status, 0, retry.output);
      assert.deepEqual(JSON.parse(readFileSync(index, "utf8")), rows);
    },
  );
}

test(
  "preset login never guesses a tag, creates from a pipe or crosses providers",
  ptyTest,
  (t) => {
    const { dir, run, id } = fixture(t);
    const index = join(dir, "profiles/index.json");
    const second = "22222222-2222-2222-2222-222222222222";
    for (const rows of [
      [{ id, name: "My work", preset: "codex" }],
      [
        { id, name: "My work", preset: "codex" },
        { id: second, name: "personal", preset: "codex" },
      ],
      [{ id, name: "codex", preset: "pi" }],
      [],
    ]) {
      const original = JSON.stringify(rows);
      writeFileSync(index, original);
      const r = run(["login", "codex"], rows.length ? [] : undefined);
      assert.equal(r.status, 1, r.output);
      assert.doesNotMatch(r.output, /Fake login>/);
      assert.match(
        r.output,
        rows.length
          ? /tag|ambiguous/i
          : /interactive terminal.*Harnesses > 2 - Add account/s,
      );
      assert.equal(readFileSync(index, "utf8"), original);
    }
  },
);

test("redirected New and Add account keep immediate tags without auto-login", (t) => {
  const { dir, env, config } = fixture(t, "opencode");
  const index = join(dir, "profiles/index.json");
  writeFileSync(index, "[]");
  const result = setupCli(
    env.HOME,
    "1\n1\n6\nfirst\nb\n1\n2\n1\nsecond\ns\ns\n",
    env,
    true,
    dir,
    config,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Fake login>|starts login/);
  const rows = JSON.parse(readFileSync(index, "utf8"));
  assert.deepEqual(
    rows.map((row: { name: string }) => row.name),
    ["first", "second"],
  );
});

test("redirected setup rejects the removed Login shortcut without saving", (t) => {
  const { dir, env, config } = fixture(t, "opencode");
  const file = join(dir, "profiles/index.json");
  writeFileSync(file, "[]");
  const result = setupCli(env.HOME, "1\n5\nb\ns\n", env, true, dir, config);
  assert.match(result.stdout, /^4 - Check for updates$/m);
  assert.match(result.stdout + result.stderr, /Invalid choice/);
  assert.doesNotMatch(result.stdout, /Fake login>|OpenCode login method/);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test(
  "a failed new Codex login keeps only the explicitly saved tag for retry",
  ptyTest,
  (t) => {
    const { dir, run } = fixture(t);
    const index = join(dir, "profiles/index.json");
    writeFileSync(index, "[]");
    const first = run(
      ["login", "codex"],
      [
        ["Choice: ", "1"],
        ["Account tag [codex]: ", ""],
        ["Choice: ", "s"],
        ["Fake login> ", "fail"],
      ],
    );
    assert.equal(first.status, 1, first.output);
    assert.match(first.output, /exit code 12/);
    const saved = readFileSync(index, "utf8");
    const [row] = JSON.parse(saved);
    const codexHome = join(dir, "profiles", row.id, ".codex");
    const existingAuth = join(codexHome, "auth.json");
    writeFileSync(existingAuth, "synthetic");
    const retry = run(["login", "CODEX"], [["Fake login> ", "again"]]);
    assert.equal(retry.status, 0, retry.output);
    assert.doesNotMatch(retry.output, /Add account/);
    assert.equal(readFileSync(index, "utf8"), saved);
    const { env, argv } = JSON.parse(
      readFileSync(join(dir, "profiles", row.id, "result"), "utf8"),
    );
    assert.equal(env.CODEX_HOME, codexHome);
    assert.equal(readFileSync(existingAuth, "utf8"), "synthetic");
    assert.deepEqual(argv.slice(1), ["login", "--device-auth"]);
  },
);

for (const action of ["create", "login"]) {
  test(
    "Harnesses rejects a reservation added at the main menu before " + action,
    ptyTest,
    (t) => {
      const { run, dir, config } = fixture(t, "opencode");
      if (action === "login")
        writeFileSync(
          config,
          "bots: []\nretired_bots: [{name: old, paths: []}]\n",
        );
      const index = join(dir, "profiles/index.json");
      const original = readFileSync(index, "utf8");
      const result = run(["setup"], [["Choice: ", "@reserve-" + action]]);
      assert.equal(readFileSync(index, "utf8"), original);
      assert.doesNotMatch(result.output, /Go API key|Fake login>/);
      assert.match(result.output, /Config changed/);
      assert.equal(result.status, 1, result.output);
    },
  );
}

for (const change of ["@config-1", "@lock-2"]) {
  test(
    "OpenCode rechecks configuration after method selection " + change,
    ptyTest,
    (t) => {
      const { run } = fixture(t, "opencode");
      const result = run(["login", "My work"], [[go[0], change]]);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /Config changed|Config locked/);
      assert.doesNotMatch(result.output, /Go API key|Fake login>/);
    },
  );
}

test("Ctrl+C cancels only the OpenCode method in setup", ptyTest, (t) => {
  const { run } = fixture(t, "opencode");
  const result = run(
    ["setup"],
    [
      ["Choice: ", "1"],
      ["Choice: ", "2"],
      ["Harness number: ", "1"],
      ["Account tag: ", "fresh"],

      [go[0], "@cancel"],
      ...back,
    ],
  );
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(
    result.output,
    /Fake login>|Invalid choice|Setup cancelled/,
  );
});

for (const [kind, steps] of [
  ["native login", [native, ["Fake login> ", "@interrupt"]]],
  ["a partial Go key", [go, [keyPrompt, "@go-cancel"]]],
  ["a buffered Go paste", [[go[0], "@go-cancel-paste"]]],
] as const) {
  test(
    "Ctrl+C during " +
      kind +
      " keeps the new account and pending rename usable",
    kind === "native login" ? ptyTest : goPtyTest,
    (t) => {
      const { run, dir } = fixture(t, "opencode");
      const result = run(
        ["setup"],
        [
          ["Choice: ", "1"],
          ["Choice: ", "3"],
          ["Account number: ", "1"],
          ["Account tag [My work]: ", "draft"],
          ["Choice: ", "1"],
          ["Harness number: ", "6"],
          ["Account tag: ", "new"],
          ...steps.map((step) => [...step]),
          // Try undo, redo, history, yank and redraw before the next command.
          ["Choice: ", "\x1f\x1e\x1b[A\x19\x0c4"],
          ["Account number: ", "1"],
          ["Account tag [draft]: ", ""],
          ["Choice: ", "s"],
          ["Choice: ", "s"],
        ],
      );
      assert.equal(result.status, 0, result.output);
      if (kind === "native login") {
        assert.match(
          result.output,
          /Fake login> .*Harnesses.*- draft\s+- new/s,
        );
        assert.match(result.output, /^terminal-restored$/m);
      }
      const rows = JSON.parse(
        readFileSync(join(dir, "profiles/index.json"), "utf8"),
      );
      assert.deepEqual(
        rows.map((p: { name: string }) => p.name),
        ["draft", "new"],
      );
    },
  );
}

function goFixture(t: TestContext) {
  const { dir, id, home } = fixture(t, "opencode");
  const folder = join(home, ".local/share/opencode");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const status = {
    configFile: undefined,
    dataDir: dir,
    bots: [],
    errors: [],
    reservedPaths: [],
    mcpPrivateHosts: [],
  };
  const login = (read: Parameters<typeof openCodeGo>[3], current = () => {}) =>
    openCodeGo(status, "My work", id, read, current);
  return { dir, id, folder, login };
}

test(
  "Go checks each managed directory before prompting",
  { skip: goSkip },
  async (t) => {
    const { dir, id, folder, login } = goFixture(t);
    const read = t.mock.fn(async () => "");
    let path = dir;
    for (const part of ["", "profiles", id, ".local", "share", "opencode"]) {
      path = join(path, part);
      chmodSync(path, 0o775);
      await assert.rejects(login(read), OpenCodeGoError);
      chmodSync(path, 0o755);
    }
    chmodSync(folder, 0o707);
    await assert.rejects(login(read), OpenCodeGoError);
    assert.equal(read.mock.callCount(), 0);
    chmodSync(folder, 0o755);
    // The project above the managed data directory is outside this check.
    chmodSync(join(dir, ".."), 0o775);
    await login(read);
    assert.equal(read.mock.callCount(), 1);
  },
);

test(
  "Go refuses a writable registry before and after the hidden prompt",
  { skip: goSkip },
  async (t) => {
    const { dir, folder, login } = goFixture(t);
    const index = join(dir, "profiles/index.json");
    const read = t.mock.fn(async () => "");
    for (const mode of [0o660, 0o602]) {
      chmodSync(index, mode);
      await assert.rejects(login(read), OpenCodeGoError);
    }
    assert.equal(read.mock.callCount(), 0);
    chmodSync(index, 0o644);
    await assert.rejects(
      login(async () => {
        chmodSync(index, 0o666);
        return randomUUID();
      }),
      OpenCodeGoError,
    );
    assert.deepEqual(readdirSync(folder), []);
  },
);

test(
  "Go warns about cleanup after publication without reporting a failed save",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const key = randomUUID();
    const messages: string[] = [];
    for (const method of ["warn", "log"] as const)
      t.mock.method(console, method, (line: string) => messages.push(line));
    const mock = t.mock.method(fs, "unlinkSync", () => {
      throw new Error("private diagnostic");
    });
    syncBuiltinESMExports();
    try {
      await login(async () => key);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    const output = messages.join("\n");
    assert.ok(/saved locally/.test(output));
    assert.ok(/warning.*temporary/i.test(output));
    assert.ok(!output.includes("private diagnostic") && !output.includes(key));
    const file = join(folder, "auth.json");
    assert.equal(fs.statSync(file).nlink, 2);
    assert.ok(
      JSON.parse(readFileSync(file, "utf8"))["opencode-go"].key === key,
    );
  },
);

test(
  "Go cleans up without publishing when the temporary file fails to close",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const close = fs.closeSync;
    let failed = false;
    const mock = t.mock.method(fs, "closeSync", (fd: number) => {
      const file = fs.fstatSync(fd).isFile();
      close(fd);
      if (file) {
        failed = true;
        throw new Error("close failed");
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        login(async () => randomUUID()),
        OpenCodeGoError,
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(failed);
    assert.deepEqual(readdirSync(folder), []);
  },
);

test(
  "Go saves only in the selected home and accepts a buffered paste",
  goPtyTest,
  (t) => {
    const { run } = fixture(t, "opencode");
    const result = run(["login", "My work"], [[go[0], "@go-buffered"]]);
    assert.equal(result.status, 0, result.output);
  },
);

test("Go accepts a hidden paste for a separate Add account", goPtyTest, (t) => {
  const { run, home } = fixture(t, "opencode");
  const result = run(
    ["setup"],
    [
      ["Choice: ", "1"],
      ["Choice: ", "2"],
      ["Harness number: ", "1"],
      ["Account tag: ", "personal"],
      go,
      [keyPrompt, "@go"],
      ...back,
    ],
  );
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readdirSync(home), []);
});

test(
  "Go blank cancels New, Login retries and returns to a safe menu",
  goPtyTest,
  (t) => {
    const { run } = missingOpenCode(t);
    const result = run(
      ["setup"],
      [
        ...newOpenCode,
        go,
        [keyPrompt, ""],
        ["Choice: ", "\x1b[A\x19b"],
        ["Choice: ", "s"],
      ],
    );
    assert.equal(result.status, 0, result.output);
    assert.doesNotMatch(result.output, /Invalid choice|Setup cancelled/);
    const retry = run(["login", "opencode"], [go, [keyPrompt, "@go"]]);
    assert.equal(retry.status, 0, retry.output);
  },
);

for (const event of [
  "stop",
  "id",
  "preset",
  "home",
  "link",
  "existing",
  "writable",
  "config",
  "lock",
]) {
  test(
    "Go refuses to publish after " + event + " during input",
    goPtyTest,
    (t) => {
      const { run } = fixture(t, "opencode");
      const result = run(
        ["login", "My work"],
        [go, [keyPrompt, "@go-" + event]],
      );
      assert.equal(result.status, 1, result.output);
      assert.equal(result.output, "");
    },
  );
}

test(
  "Go refuses public auth before input and suggests native login",
  ptyTest,
  (t) => {
    const { run, home } = fixture(t, "opencode");
    const dir = join(home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const auth = join(dir, "auth.json");
    const original = JSON.stringify({ other: { type: "api" } });
    writeFileSync(auth, original);
    chmodSync(auth, 0o644);
    const result = run(["login", "My work"], [go]);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /auth\.json.*native OpenCode login/i);
    assert.doesNotMatch(result.output, /Go API key|Fake login>/);
    assert.equal(readFileSync(auth, "utf8"), original);
  },
);

test(
  "Go rejects symlinked data ancestors, provider directory and dangling auth",
  ptyTest,
  (t) => {
    for (const part of ["data", "opencode", "auth.json"]) {
      const { run, home, dir, env } = fixture(t, "opencode");
      const target = join(env.HOME, "outside");
      const path =
        part === "data"
          ? dir
          : join(
              home,
              ".local/share/opencode",
              part === "opencode" ? "" : part,
            );
      if (part === "data") renameSync(dir, target);
      else mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      if (part === "opencode") mkdirSync(target);
      symlinkSync(target, path);
      const result = run(["login", "My work"], [go]);
      assert.equal(result.status, 1, result.output);
      assert.doesNotMatch(result.output, /Go API key|Fake login>/);
      assert.match(result.output, /native OpenCode login/i);
    }
  },
);

for (const stage of [
  "@go-confirm",
  "@go-confirm-replace",
  "@go-confirm-long",
  "@go-confirm-split",
]) {
  test(
    "Go hides and discards buffered confirmation paste " + stage,
    goPtyTest,
    (t) => {
      const { run, home } = fixture(t, "opencode");
      const folder = join(home, ".local/share/opencode");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "auth.json"), '{"opencode-go":{}}', {
        mode: 0o600,
      });
      const result = run(["login", "My work"], [[go[0], stage]]);
      assert.equal(result.status, 0, result.output);
    },
  );
}

for (const [choice, prompt, reply] of [
  ["4", "Type remove opencode to confirm: ", "@go-uninstall"],
  ["3", '"My work"? (y/N) [n]: ', "@go-remove"],
]) {
  test(
    "profile confirmation discards trailing paste " + reply,
    goPtyTest,
    (t) => {
      const { run, dir } = fixture(t, "opencode");
      const idx = join(dir, "profiles/index.json");
      const rows = JSON.parse(readFileSync(idx, "utf8"));
      if (reply === "@go-remove") {
        rows.push({
          name: "spare",
          preset: "opencode",
          id: "33333333-3333-3333-8333-333333333333",
        });
        writeFileSync(idx, JSON.stringify(rows));
      }
      const result = run(
        ["setup"],
        [
          ["Choice: ", "1"],
          ["Choice: ", choice],
          ["number: ", "1"],
          [prompt, reply],
          ...back,
        ],
      );
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(JSON.parse(readFileSync(idx, "utf8")), rows);
    },
  );
}

for (const [kind, reply] of [
  ["multiline", "yes\rs"],
  ["bracketed", "\x1b[200~yes\x1b[201~"],
]) {
  test(
    `profile deletion rejects ${kind} paste and echoes a fresh response`,
    goPtyTest,
    (t) => {
      const { run, dir } = fixture(t, "opencode");
      const idx = join(dir, "profiles/index.json");
      const rows = JSON.parse(readFileSync(idx, "utf8"));
      rows.push({
        name: "spare",
        preset: "opencode",
        id: "33333333-3333-3333-8333-333333333333",
      });
      writeFileSync(idx, JSON.stringify(rows));
      const result = run(
        ["setup"],
        [
          ["Choice: ", "1"],
          ["Choice: ", "3"],
          ["number: ", "1"],
          ['"My work"? (y/N) [n]: ', reply],
          ["Choice: ", "3"],
          ["number: ", "1"],
          ['"My work"? (y/N) [n]: ', "no"],
          ...back,
        ],
      );
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(JSON.parse(readFileSync(idx, "utf8")), rows);
      assert.doesNotMatch(result.output, /Removal .*staged|Removal pending/);
      assert.match(result.output, /\[n\]: no/);
    },
  );
}
test(
  "Go adds only with consent and needs separate replacement consent",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const auth = join(folder, "auth.json");
    const provider = `"opencode": {"type":"api","key":"${randomUUID()}","n":9007199254740993,"extra":[{"a":"}"}]}`;
    const original = `{ ${provider} }\n`;
    writeFileSync(auth, original, { mode: 0o600 });
    const key = randomUUID();
    const messages: string[] = [];
    t.mock.method(console, "log", (msg: string) => messages.push(msg));
    async function attempt(...answers: string[]) {
      await login(async (prompt, hidden) => {
        const answer = answers.shift();
        assert.ok(answer !== undefined);
        assert.equal(hidden, prompt.includes("API key"));
        assert.equal(prompt.includes("hidden"), hidden);
        return answer;
      });
      assert.equal(answers.length, 0);
    }
    await attempt("");
    await attempt("yes", "");
    assert.ok(
      readFileSync(auth, "utf8") === original &&
        readdirSync(folder).length === 1,
    );
    await attempt("yes", key);
    const added = readFileSync(auth, "utf8");
    assert.ok(
      added.includes(provider) && JSON.parse(added)["opencode-go"].key === key,
    );
    await attempt("yes", "yes");
    assert.ok(
      readFileSync(auth, "utf8") === added && readdirSync(folder).length === 2,
    );
    const replacement = randomUUID();
    await attempt("yes", "replace", replacement);
    const updated = readFileSync(auth, "utf8");
    assert.ok(
      updated.includes(provider) &&
        JSON.parse(updated)["opencode-go"].key === replacement,
    );
    const files = readdirSync(folder);
    assert.equal(files.length, 3);
    for (const name of files) {
      const path = join(folder, name);
      const stat = fs.lstatSync(path);
      assert.ok(
        stat.isFile() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600,
      );
      if (path !== auth)
        assert.ok(messages.some((line) => line.includes(name)));
    }
    for (const text of [original, added])
      assert.ok(
        files.some((name) => readFileSync(join(folder, name), "utf8") === text),
      );
    assert.ok(
      !messages.some(
        (line) => line.includes(key) || line.includes(replacement),
      ),
    );
  },
);

test(
  "Go rejects invalid, ambiguous and unsafe auth before consent",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const auth = join(folder, "auth.json");
    const read = t.mock.fn(async () => "");
    for (const input of [
      "null",
      "[]",
      "{",
      "true",
      '{"a":null}',
      '{"a":[]}',
      '{"opencode":{}, "opencod\\u0065":{}}',
      '{"a":{"nested":[{"k":1,"k":2}]}}',
      Buffer.from([123, 34, 255, 34, 58, 123, 125, 125]),
    ]) {
      writeFileSync(auth, input, { mode: 0o600 });
      await assert.rejects(login(read), OpenCodeGoError);
    }
    writeFileSync(auth, "{}");
    for (const mode of [0o400, 0o640, 0o660, 0o1600]) {
      chmodSync(auth, mode);
      await assert.rejects(login(read), OpenCodeGoError);
    }
    chmodSync(auth, 0o600);
    fs.linkSync(auth, join(folder, "alias"));
    await assert.rejects(login(read), OpenCodeGoError);
    assert.equal(read.mock.callCount(), 0);
  },
);

for (const change of ["edited", "removed", "replaced", "mode", "registry"]) {
  test(
    "Go preserves competing changes during input: " + change,
    { skip: goSkip },
    async (t) => {
      const { dir, folder, login } = goFixture(t);
      const auth = join(folder, "auth.json");
      writeFileSync(auth, "{}", { mode: 0o600 });
      let reached = false;
      await assert.rejects(
        login(async (prompt) => {
          if (prompt !== keyPrompt) return "yes";
          reached = true;
          if (change === "edited") writeFileSync(auth, '{"other":{}}');
          if (change === "removed") fs.unlinkSync(auth);
          if (change === "replaced") {
            renameSync(auth, join(folder, "old"));
            writeFileSync(auth, "{}", { mode: 0o600 });
          }
          if (change === "mode") chmodSync(auth, 0o644);
          if (change === "registry")
            fs.appendFileSync(join(dir, "profiles/index.json"), " ");
          return randomUUID();
        }),
        OpenCodeGoError,
      );
      assert.ok(reached);
      if (change === "removed") assert.ok(!existsSync(auth));
      else
        assert.ok(
          readFileSync(auth, "utf8") ===
            (change === "edited" ? '{"other":{}}' : "{}"),
        );
    },
  );
}

test(
  "Go leaves a competing update intact at atomic publication",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const auth = join(folder, "auth.json");
    writeFileSync(auth, "{}", { mode: 0o600 });
    let raced = false;
    const spawn = childProcess.spawnSync;
    const mock = t.mock.method(
      childProcess,
      "spawnSync",
      (file: string, args: string[], options: SpawnSyncOptions) => {
        if (args[2].includes("renameat2")) {
          raced = true;
          writeFileSync(auth, '{"other":{}}');
        }
        return spawn(file, args, options);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        login(async (prompt) => (prompt === keyPrompt ? randomUUID() : "yes")),
        OpenCodeGoError,
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(raced && readFileSync(auth, "utf8") === '{"other":{}}');
    assert.deepEqual(readdirSync(folder), ["auth.json"]);
  },
);

test(
  "Go restores the original if the staged entry becomes a symlink at exchange",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const auth = join(folder, "auth.json");
    writeFileSync(auth, "{}", { mode: 0o600 });
    const original = fs.lstatSync(auth);
    const spawn = childProcess.spawnSync;
    const mock = t.mock.method(
      childProcess,
      "spawnSync",
      (file: string, args: string[], options: SpawnSyncOptions) => {
        // Change just the staged name after the helper's final checks.
        args[2] = args[2].replace(
          "\nswap()\n",
          `
os.rename(backup, b"staged", src_dir_fd=3, dst_dir_fd=3)
os.symlink(b"elsewhere", backup, dir_fd=3)
swap()
`,
        );
        return spawn(file, args, options);
      },
    );
    syncBuiltinESMExports();
    t.mock.method(console, "warn", () => {});
    try {
      await assert.rejects(
        login(async (prompt) =>
          prompt.includes("auth.json") ? "yes" : randomUUID(),
        ),
        OpenCodeGoError,
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(existsSync(join(folder, "staged")));
    assert.equal(fs.lstatSync(auth).ino, original.ino);
    assert.ok(readFileSync(auth, "utf8") === "{}");
    const backup = readdirSync(folder).find((name) =>
      name.startsWith("auth.json.bak-"),
    );
    assert.ok(backup && fs.lstatSync(join(folder, backup)).isSymbolicLink());
  },
);

test(
  "Go rechecks the registered home after staging",
  { skip: goSkip },
  async (t) => {
    const { folder, login } = goFixture(t);
    const auth = join(folder, "auth.json");
    writeFileSync(auth, "{}", { mode: 0o600 });
    let moved = false;
    await assert.rejects(
      login(
        async (prompt) => (prompt === keyPrompt ? randomUUID() : "yes"),
        () => {
          if (readdirSync(folder).length > 1) {
            moved = true;
            renameSync(folder, folder + ".old");
            mkdirSync(folder);
          }
        },
      ),
      OpenCodeGoError,
    );
    assert.ok(
      moved &&
        readFileSync(join(folder + ".old", "auth.json"), "utf8") === "{}",
    );
    assert.deepEqual(readdirSync(folder), []);
  },
);

for (const timing of ["before exchange", "after exchange"]) {
  test(
    "Go preserves an in-place write " + timing,
    { skip: goSkip },
    async (t) => {
      const { folder, login } = goFixture(t);
      const auth = join(folder, "auth.json");
      writeFileSync(auth, "{}", { mode: 0o600 });
      const spawn = childProcess.spawnSync;
      const mock = t.mock.method(
        childProcess,
        "spawnSync",
        (file: string, args: string[], options: SpawnSyncOptions) => {
          if (args[2].includes("renameat2")) {
            if (timing === "before exchange")
              writeFileSync(join(folder, args[3]), '{"other":{}}');
            else
              args[2] = args[2].replace(
                "\nswap()\n",
                `
swap()
fd = os.open(auth, os.O_WRONLY | os.O_TRUNC, dir_fd=3)
os.write(fd, b'{"other":{}}')
os.close(fd)
`,
              );
          }
          return spawn(file, args, options);
        },
      );
      syncBuiltinESMExports();
      t.mock.method(console, "warn", () => {});
      try {
        await assert.rejects(
          login(async (prompt) =>
            prompt === keyPrompt ? randomUUID() : "yes",
          ),
          OpenCodeGoError,
        );
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      const backup = readdirSync(folder).find((name) =>
        name.startsWith("auth.json.bak-"),
      );
      assert.ok(backup);
      const after = timing === "after exchange";
      assert.ok(readFileSync(auth, "utf8") === (after ? '{"other":{}}' : "{}"));
      assert.ok(
        readFileSync(join(folder, backup), "utf8") ===
          (after ? "{}" : '{"other":{}}'),
      );
    },
  );
}

test(
  "fio login hides add-account for bare gemini while preserving existing named Gemini login",
  ptyTest,
  (t) => {
    const { dir, run, home } = fixture(t, "gemini");
    // Existing named Gemini profile still logs in.
    const existing = run(["login", "My work"], [["Fake login> ", "ok"]]);
    assert.equal(existing.status, 0, existing.output);
    assert.ok(existsSync(join(home, "result")));

    // Bare `fio login gemini` with no named account rejects instead of offering Add account.
    writeFileSync(join(dir, "profiles", "index.json"), "[]\n", { mode: 0o600 });
    const bare = run(["login", "gemini"], []);
    assert.notEqual(bare.status, 0);
    assert.match(
      bare.output,
      /Unknown named profile\. Check Harnesses in fio setup\./,
    );
    assert.doesNotMatch(bare.output, /1 - Add account/);
  },
);

test(
  "Antigravity login uses a remote-friendly PTY in the named home",
  ptyTest,
  (t) => {
    const { run, read, id, home, bin } = fixture(t, "agy");
    const result = run(["login", "My work"], [["Fake login> ", "ok"]]);
    assert.equal(result.status, 0, result.output);
    const login = read();
    assert.deepEqual(login.argv, [join(bin, "agy"), "login", "--no-browser"]);
    assert.equal(login.env.FIO_PROFILE, id);
    assert.equal(login.env.HOME, home);
    assert.equal(login.cwd, home);
    assert.deepEqual(login.tty, [true, true, true]);
  },
);
