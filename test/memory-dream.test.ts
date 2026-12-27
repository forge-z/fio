import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withDir } from "./helpers.js";

const cli = fileURLToPath(new URL("../dist/main.js", import.meta.url));
function setup(dir: string) {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "dream", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { HOME: dir },
    });
  const config = join(dir, "sample.yaml");
  writeFileSync(
    config,
    "bots:\n  - name: sample\n    channel: {type: console}\n    agent: {command: unused}\n    memory_dir: notes\n",
  );
  mkdirSync(join(dir, "notes"));
  const path = join(dir, "notes", "MEMORY.md");
  const review = () => run("--bot", "sample", "--config", config);
  return { run, review, config, path };
}

test("offline Dream CLI reports deterministic line references only and never opens private memory", async () => {
  await withDir("fio-dream-", async (dir) => {
    const { review, path } = setup(dir);
    const text = [
      "# Shared",
      "- Color: violet",
      "* COLOR:  violet",
      "- Remote access enabled",
      "- Remote access disabled",
      "- Prazo de revisão 2 dias",
      "- Prazo de revisão 2 semanas",
      "- Plan: round",
      "- Plan: square",
      "- Do not use tall labels",
      "- Do use tall labels",
      "- Cover width 20",
      "- Cover width 30",
      "- Different width 20",
    ].join("\n");
    writeFileSync(path, text);
    writeFileSync(join(dir, "notes", "PROFILE.md"), "- Same\n- Same\n");
    const result = review();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, review().stdout);
    assert.match(
      result.stdout,
      /items: 13, possible conflicts: 5, duplicates: 1/,
    );
    assert.match(
      result.stdout,
      /Possible conflict: lines 4 and 5[\s\S]*lines 6 and 7[\s\S]*lines 8 and 9[\s\S]*lines 10 and 11[\s\S]*lines 12 and 13[\s\S]*Duplicate: lines 2 and 3/,
    );
    assert.doesNotMatch(result.stdout, /violet|Prazo|Remote|Plan|Same|14/);
    assert.equal(readFileSync(path, "utf8"), text);
    assert.equal(existsSync(join(dir, "data", "fio.sqlite")), false);
  });
});

test("Dream requires explicit bot selection and refuses unsafe or oversized files", async () => {
  await withDir("fio-dream-", async (dir) => {
    const { run, review, config, path } = setup(dir);
    assert.match(run("--help").stdout, /fio dream --bot/);
    assert.notEqual(run("--config", config).status, 0);
    assert.notEqual(run("--bot", "other", "--config", config).status, 0);
    assert.notEqual(
      run("--bot", "other", "--bot", "sample", "--config", config).status,
      0,
    );
    assert.match(review().stdout, /items: 0/);
    assert.equal(existsSync(path), false);
    symlinkSync(config, path);
    assert.match(review().stderr, /Cannot safely read/);
    unlinkSync(path);
    writeFileSync(path, "- " + "x".repeat(8000));
    assert.match(review().stderr, /exceeds/);
    writeFileSync(path, "- text\n".repeat(101));
    assert.match(review().stderr, /up to 100/);
  });
});
