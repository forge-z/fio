// Regression guards: pending bot drafts vs harness removals, retryable saves.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withDir } from "./helpers.js";
import { administer } from "../src/bots.js";
import { loadConfig } from "../src/config.js";
import { harnessDraft } from "../src/profiles.js";
import { listenRestart } from "../src/restart.js";

async function isolated(prefix: string, fn: (dir: string) => Promise<void>) {
  const old = process.env;
  process.env = { PATH: "/usr/bin:/bin" };
  try {
    await withDir(prefix, fn);
  } finally {
    process.env = old;
  }
}

function capture(t: TestContext) {
  const output: string[] = [];
  t.mock.method(console, "log", (v: unknown) => output.push(String(v)));
  return output;
}

async function drive(file: string, answers: string[]) {
  const ask = async (prompt: string, fallback = "") => {
    assert.ok(answers.length, "Missing input for " + prompt);
    return answers.shift()! || fallback;
  };
  await administer(file, ask, (prompt) => ask(prompt));
  assert.deepEqual(answers, []);
}

function fixture(dir: string) {
  const bin = join(dir, "data/harnesses/claude/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "claude-agent-acp"])
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  return join(dir, "fio.yaml");
}

const twoAccounts = () => [
  "1",
  "1",
  "2",
  "work",
  "2",
  "1",
  "personal",
  "s",
  "s",
];
// No fio.yaml yet: setup works from an empty saved status.
const status = (dir: string) =>
  ({
    dataDir: join(dir, "data"),
    configFile: join(dir, "fio.yaml"),
    bots: [],
    errors: [],
    reservedPaths: [],
  }) as unknown as Parameters<typeof harnessDraft>[0];

test("a pending bot draft blocks uninstalling the harness it uses", async (t) =>
  isolated("fio-guards-uninstall-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    await drive(file, ["1", "1", "2", "work", "s", "s"]);
    const server = await listenRestart(file, join(dirname(file), "data"), () =>
      Promise.resolve(),
    );
    try {
      await drive(file, [
        "2",
        ...["1", "1", "one", "2", "1", "3", "1", "123:synthetic", "42", "s"],
        "s",
        // Harnesses → Uninstall harness → Claude Code → confirm, then leave.
        ...["1", "4", "1", "remove claude", "s"],
        "s",
      ]);
    } finally {
      server.close();
    }
    assert.match(output.join("\n"), /Harness in use by: one/);
    assert.ok(
      existsSync(join(dir, "data/harnesses/claude/node_modules/.bin/claude")),
    );
    assert.equal(loadConfig(file).bots[0].name, "one");
  }));

test("b in Harnesses keeps removals staged in an earlier visit", async (t) =>
  isolated("fio-guards-restore-", async (dir) => {
    capture(t);
    await drive(fixture(dir), twoAccounts());
    const draft = harnessDraft(status(dir));
    const names = () => draft.draft.map((p) => p.name).sort();
    // Visit 1 stages a removal and leaves with s.
    draft.snapshot();
    draft.draft.splice(
      draft.draft.findIndex((p) => p.name === "work"),
      1,
    );
    // Visit 2 changes nothing and leaves with b.
    draft.snapshot()();
    assert.deepEqual(names(), ["personal"]);
    assert.ok(draft.changed());
  }));

test("a committed harness draft rebases so a retry does not fail or repeat", async (t) =>
  isolated("fio-guards-commit-", async (dir) => {
    capture(t);
    await drive(fixture(dir), twoAccounts());
    const draft = harnessDraft(status(dir));
    draft.draft.splice(
      draft.draft.findIndex((p) => p.name === "work"),
      1,
    );
    draft.commit();
    assert.equal(draft.changed(), false);
    assert.deepEqual(
      draft.original.map((p) => p.name),
      ["personal"],
    );
    // A later failure elsewhere leads to another root s.
    draft.commit();
    // b after the commit must not bring the removed account back.
    draft.snapshot()();
    assert.deepEqual(
      draft.draft.map((p) => p.name),
      ["personal"],
    );
  }));
