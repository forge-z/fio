import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectConfig } from "../src/config.js";
import { harness } from "../src/harnesses.js";
import { loginProfile, profileStatus } from "../src/profile-login.js";
import { harnessDraft, listProfiles, profileMenu } from "../src/profiles.js";

function fixture(t: TestContext, preset: string) {
  const dir = mkdtempSync(join(tmpdir(), "fio login '"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const status = inspectConfig(
    "bots: [{name: bot, channel: {type: console}, agent: {command: example}}]",
    { baseDir: dir, dataDir: dir, env: {} },
  );
  const id = randomUUID();
  const home = join(dir, "profiles", id);
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(dir, "profiles", "index.json"),
    JSON.stringify([{ name: "Work", id, preset }]),
  );
  const h = harness(dir, preset);
  mkdirSync(h.binDir, { recursive: true });
  writeFileSync(h.agent.command, "", { mode: 0o700 });
  const bin = join(h.binDir, preset);
  const fake = (script: string) =>
    writeFileSync(
      bin,
      `#!/bin/sh
echo "$PWD|$HOME|$FIO_PROFILE|$0|$*" > "$HOME/trace"
${script}
`,
      { mode: 0o700 },
    );
  fake("exit 0");
  return { status, home, id, bin, fake, trace: join(home, "trace") };
}

function login(
  status: ReturnType<typeof inspectConfig>,
  input = true,
  output = true,
) {
  const restore: (() => void)[] = [];
  for (const [stream, value] of [
    [process.stdin, input],
    [process.stdout, output],
  ] as const) {
    const old = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value, configurable: true });
    restore.push(() => {
      if (old) Object.defineProperty(stream, "isTTY", old);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  try {
    loginProfile(status, "Work");
  } finally {
    for (const reset of restore) reset();
  }
}

// Add account publishes at once; Rename tag is staged until the root s commit.
for (const [action, mode, answers] of [
  ["immediate add", 0o660, ["2", "1", "New", "b"]],
  ["ordinary save", 0o602, ["4", "1", "Renamed", "s"]],
] as const) {
  test(`${action} refuses to republish a writable profile index`, async (t) => {
    const { status, id } = fixture(t, "opencode");
    const root = join(status.dataDir, "profiles");
    const index = join(root, "index.json");
    const other = randomUUID();
    mkdirSync(join(root, other));
    const swapped = JSON.stringify([
      { name: "Work", id: other, preset: "opencode" },
      { name: "Personal", id, preset: "opencode" },
    ]);
    writeFileSync(index, swapped);
    chmodSync(index, mode);
    assert.equal(listProfiles(status.dataDir, status.bots)[0].name, "Work");
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => lines.push(line));
    for (const stream of [process.stdin, process.stdout]) {
      const old = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        value: true,
        configurable: true,
      });
      t.after(() => {
        if (old) Object.defineProperty(stream, "isTTY", old);
        else Reflect.deleteProperty(stream, "isTTY");
      });
    }
    const inputs = [...answers];
    const edit = harnessDraft(status);
    await profileMenu({ ask: async () => inputs.shift() ?? "b" }, status, edit);
    assert.deepEqual(inputs, []);
    if (action === "immediate add")
      assert.match(lines.join("\n"), /Unsafe profile index.*Account not saved/);
    else assert.throws(() => edit.commit(), /Unsafe profile index/);
    assert.equal(readFileSync(index, "utf8"), swapped);
    assert.deepEqual(
      readdirSync(root).sort(),
      [id, other, "index.json"].sort(),
    );
  });
}

test("login runs managed Codex device auth in the selected profile", (t) => {
  const { status, home, id, bin, trace } = fixture(t, "codex");
  login(status);
  assert.equal(
    readFileSync(trace, "utf8").trim(),
    [home, home, id, bin, "login --device-auth"].join("|"),
  );
});

test("native login blocks named uninstall until the provider exits", async (t) => {
  const { status, bin, fake } = fixture(t, "opencode");
  chmodSync(join(status.dataDir, "profiles/index.json"), 0o600);
  t.mock.method(console, "log", () => {});
  fake(`"${process.execPath}" --import "${import.meta.resolve("tsx")}" --input-type=module > "$HOME/menu" <<'JS'
import { inspectConfig } from "${new URL("../src/config.ts", import.meta.url)}";
import { profileMenu } from "${new URL("../src/profiles.ts", import.meta.url)}";
const dataDir = ${JSON.stringify(status.dataDir)};
const status = inspectConfig(
  "bots: [{name: bot, channel: {type: console}, agent: {command: example}}]",
  { baseDir: dataDir, dataDir, env: {} },
);
const steps = ["4", "1", "remove opencode", "b"];
try {
  await profileMenu({ ask: async () => steps.shift() ?? "b" }, status);
} catch (error) {
  if (!/locked/i.test(error.message)) throw error;
  process.exit(0);
}
throw new Error("Uninstall was not blocked");
JS`);
  login(status);
  assert.ok(existsSync(bin));
  assert.equal(listProfiles(status.dataDir, status.bots)[0].name, "Work");
  // 1 New, 2 Add account, 3 Rename tag, 4 Uninstall harness (one account).
  const steps = ["4", "1", "remove opencode", "b"];
  await profileMenu({ ask: async () => steps.shift() ?? "b" }, status);
  assert.ok(!existsSync(bin));
});

test("login requires both terminal streams before launching", (t) => {
  const { status, trace } = fixture(t, "claude");
  for (const input of [true, false]) {
    assert.throws(() => login(status, input, !input), /terminal/i);
  }
  assert.equal(existsSync(trace), false);
});

test("Pi gives interactive instructions and reports failed or interrupted exits", (t) => {
  const { status, fake } = fixture(t, "pi");
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  fake("exit 12");
  assert.throws(() => login(status), /12/);
  assert.match(lines.join(" "), /\/login/);
  fake("kill -TERM $$");
  assert.throws(() => login(status), /SIGTERM/);
});

test("Claude status reads only the native loggedIn boolean", async (t) => {
  const { status, home, id, bin, trace, fake } = fixture(t, "claude");
  fake(`echo '{"loggedIn":true,"email":"private@example.org"}'`);
  assert.equal(await profileStatus(status, "Work"), "Signed in");
  assert.equal(
    readFileSync(trace, "utf8").trim(),
    [home, home, id, bin, "auth status"].join("|"),
  );
  fake(`echo '{"loggedIn":false}'; exit 1`);
  assert.equal(await profileStatus(status, "Work"), "Signed out");
  for (const body of [
    `echo '{"loggedIn":"false"}'`,
    `echo '{"loggedIn":true}'; exit 1`,
    `echo '{"loggedIn":true}'; echo secret >&2`,
    "echo private",
  ]) {
    fake(body);
    assert.equal(await profileStatus(status, "Work"), undefined);
  }
});

test("Codex status recognizes explicit answers and suppresses ambiguous output", async (t) => {
  const { status, trace, fake } = fixture(t, "codex");
  fake("echo 'Logged in using ChatGPT' >&2");
  assert.equal(await profileStatus(status, "Work"), "Signed in");
  assert.match(readFileSync(trace, "utf8"), /login status\n$/);
  fake("echo 'Not logged in' >&2; exit 1");
  assert.equal(await profileStatus(status, "Work"), "Signed out");
  for (const body of [
    "echo 'Logged in using ChatGPT'; exit 2",
    "echo 'Logged in using ChatGPT'; echo 'Not logged in' >&2",
    "echo 'Logged in using ChatGPT maybe'",
    "echo secret",
    "kill -TERM $$",
  ]) {
    fake(body);
    assert.equal(await profileStatus(status, "Work"), undefined);
  }
});

test("unsupported providers never start a status process", async (t) => {
  const { status, trace } = fixture(t, "pi");
  assert.equal(await profileStatus(status, "Work"), undefined);
  assert.ok(!existsSync(trace));
});

test("login error for an unknown account points to Harnesses without huge commands", (t) => {
  const { status } = fixture(t, "claude");
  assert.throws(
    () => loginProfile(status, "missing"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Check Harnesses in fio setup\./);
      assert.doesNotMatch(error.message, /Install harness|export PATH|env -i/);
      return true;
    },
  );
});

test(
  "status bounds output and time even for a stalled CLI",
  { timeout: 5000 },
  async (t) => {
    const { status, fake, trace } = fixture(t, "claude");
    fake(`echo '{"loggedIn":true}'; printf '%100000s' x | tr x ' '`);
    assert.equal(await profileStatus(status, "Work"), undefined);
    assert.ok(existsSync(trace));
    fake("trap '' TERM; exec sleep 10");
    assert.equal(await profileStatus(status, "Work"), undefined);
  },
);
