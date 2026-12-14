import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  existsSync,
  linkSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadWeb, readWeb, saveWeb } from "../src/web/config.js";
import { webMenu } from "../src/web/setup.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-web-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "web.json") };
}
const disabled = { search: [], extract: [], keys: {} };
test("web is opt-in and resolves only active keys without persisting overrides", (t) => {
  const { dir, path } = fixture(t);
  const env = {
    BRAVE_API_KEY_FILE: "missing",
    EXA_API_KEY: "fake-env",
    TAVILY_API_KEY: "fake-lower-priority",
    TAVILY_API_KEY_FILE: join(dir, "key"),
  };
  assert.deepEqual(loadWeb(dir, env), disabled);
  writeFileSync(env.TAVILY_API_KEY_FILE, "fake-file\n");
  const stored = {
    search: ["tavily", "exa"],
    extract: ["local", "exa"],
    keys: { brave: "fake-unused", exa: "fake-stored" },
  };
  writeFileSync(path, JSON.stringify(stored), { mode: 0o600 });
  assert.deepEqual(loadWeb(dir, env), {
    ...stored,
    keys: { exa: "fake-env", tavily: "fake-file" },
  });
  assert.deepEqual(loadWeb(dir, {}).keys, { exa: "fake-stored" });
  writeFileSync(env.TAVILY_API_KEY_FILE, "invalid key");
  for (const file of [join(dir, "missing"), env.TAVILY_API_KEY_FILE, ""]) {
    assert.deepEqual(
      loadWeb(dir, { EXA_API_KEY_FILE: file, EXA_API_KEY: "fake-env" }).keys,
      {},
    );
  }
  assert.deepEqual(loadWeb(dir, { EXA_API_KEY: "Bearer fake-value" }).keys, {
    exa: "fake-value",
  });
  assert.deepEqual(loadWeb(dir, { EXA_API_KEY: "replace_with_key" }).keys, {
    exa: "fake-stored",
  });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), stored);
});
test("invalid settings and unsafe files fail without exposing input", (t) => {
  const { dir, path } = fixture(t);
  for (const bad of [
    { search: ["local"] },
    { extract: ["brave"] },
    { search: ["exa", "exa"] },
    { keys: { unknown: "fake" } },
    { keys: { exa: "a\nb" } },
    { search: "exa" },
    { extra: "fake" },
  ]) {
    writeFileSync(path, JSON.stringify({ ...disabled, ...bad }), {
      mode: 0o600,
    });
    assert.throws(() => loadWeb(dir, {}), /^Error: Invalid web settings\.$/);
  }
  writeFileSync(path, "fake-secret");
  assert.throws(() => loadWeb(dir, {}), /^Error: Invalid web settings\.$/);
  rmSync(path);
  writeFileSync(join(dir, "other"), JSON.stringify(disabled), { mode: 0o600 });
  symlinkSync("other", path);
  assert.throws(() => loadWeb(dir, {}));
});
test("guided menu configures chains, rotates and removes keys, disables and cancels", async (t) => {
  const { dir, path } = fixture(t);
  const output: string[] = [];
  // The menu stages a draft; saving a changed draft stands in for root s.
  async function run(...answers: string[]) {
    const before = readWeb(dir);
    const draft = await webMenu(
      before,
      {},
      async (prompt, hidden) => {
        output.push(prompt);
        const answer = answers.shift();
        if (answer === undefined) throw new Error("EOF");
        if (answer.startsWith("fake-")) assert.equal(hidden, true);
        return answer;
      },
      (line) => output.push(line),
    );
    if (draft && JSON.stringify(draft) !== JSON.stringify(before))
      saveWeb(dir, draft);
  }
  await run("s");
  assert.equal(existsSync(path), false);
  await run("1", "local", "exa", "fake-first", "2", "tavily", "", "s");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(loadWeb(dir, {}), {
    search: ["exa", "tavily"],
    extract: ["exa", "tavily"],
    keys: { exa: "fake-first" },
  });
  await run("1", "exa", "fake-second", "s");
  assert.equal(loadWeb(dir, {}).keys.exa, "fake-second");
  await run("1", "exa", "-", "1", "0", "b");
  assert.equal(loadWeb(dir, {}).keys.exa, "fake-second");
  await run("1", "exa", "-", "1", "0", "s");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), disabled);
  assert.doesNotMatch(output.join(" "), /fake-/);
  assert.match(output.join(" "), /TAVILY_API_KEY/);
  assert.match(output.join(" "), /Fallback provider/);
  assert.doesNotMatch(output.join("\n"), /^q - /m);
});

const command =
  'import {setupWeb} from "./src/web/setup.ts"; await setupWeb(process.argv[1])';
test("non-interactive setup refuses input", (t) => {
  const { dir } = fixture(t);
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", command, dir],
    { input: "fake-secret", encoding: "utf8", env: { PATH: process.env.PATH } },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /interactive terminal/);
  assert.doesNotMatch(result.stdout + result.stderr, /fake-secret/);
});
test(
  "terminal never echoes pasted key, even with buffered answers",
  { skip: process.platform !== "linux", timeout: 6000 },
  async (t) => {
    const { dir, path } = fixture(t);
    const child = spawn(
      "script",
      [
        "-qec",
        'node --import tsx src/main.ts setup web --config "$DIR/fio.yaml"',
        "/dev/null",
      ],
      { env: { PATH: process.env.PATH, DIR: dir, FIO_DATA_DIR: dir } },
    );
    t.after(() => child.kill());
    let output = "",
      sent = false;
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (!sent && output.includes("Choice: ")) {
        sent = true;
        child.stdin.write("1\rexa\rfake-secret\rs\r");
      }
    });
    const status = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(status, 0);
    assert.equal(
      JSON.parse(readFileSync(path, "utf8")).keys.exa,
      "fake-secret",
    );
    assert.doesNotMatch(output, /fake-secret/);
  },
);

test("rejects oversized credential files before trimming the content and refuses hard-linked settings", (t) => {
  const { dir, path } = fixture(t);
  const file = join(dir, "key");
  writeFileSync(file, " ".repeat(100000) + "fixture-key");
  writeFileSync(path, JSON.stringify({ ...disabled, search: ["exa"] }), {
    mode: 0o600,
  });
  assert.deepEqual(loadWeb(dir, { EXA_API_KEY_FILE: file }).keys, {});
  linkSync(path, join(dir, "other"));
  assert.throws(() => loadWeb(dir, {}), /Invalid/);
});

test("maximum length keys round-trip even with JSON escaping", async (t) => {
  const { dir } = fixture(t);
  const { saveWeb, readWeb } = await import("../src/web/config.js");
  const { WEB_CHOICES } = await import("../src/web/providers.js");
  const keys = Object.fromEntries(
    WEB_CHOICES.search.map((p) => [p, '"'.repeat(4096)]),
  );
  saveWeb(dir, { ...disabled, keys });
  assert.deepEqual(readWeb(dir).keys, keys);
});

test(
  "terminal editing cannot redisplay a deleted key on later prompts",
  { skip: process.platform !== "linux", timeout: 6000 },
  async (t) => {
    const { dir } = fixture(t);
    const child = spawn(
      "script",
      ["-qec", "node --import tsx src/main.ts setup web", "/dev/null"],
      { env: { PATH: process.env.PATH, FIO_DATA_DIR: dir, TERM: "xterm" } },
    );
    t.after(() => child.kill());
    let output = "",
      i = 0,
      cursor = 0;
    const steps = [
      ["Choice: ", "1\r"],
      ["Choice: ", "exa\r"],
      ["hidden): ", "fixture-deleted\x15fixture-updated\r"],
      ["Choice: ", "\x19\x15b\r"],
    ];
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const next = steps[i];
      if (!next) return;
      const at = output.indexOf(next[0], cursor);
      if (at < 0) return;
      cursor = at + next[0].length;
      i++;
      child.stdin.write(next[1]);
    });
    const status = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(status, 0);
    assert.equal(i, steps.length);
    assert.doesNotMatch(output, /fixture-(deleted|updated)/);
  },
);
