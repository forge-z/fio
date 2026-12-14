import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { botDefaults } from "../src/config.js";
import { memoryHarness } from "../src/memory/harness.js";

function fixture(t: TestContext, script: string) {
  const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bot = botDefaults("fake", dir);
  bot.agent.command = join(dir, "pi-acp");
  writeFileSync(bot.agent.command, "#!/bin/sh\nexit 1", { mode: 0o700 });
  writeFileSync(join(dir, "pi"), `#!${process.execPath}\n${script}`, {
    mode: 0o700,
  });
  const env = {
    HOME: dir,
    PI_CODING_AGENT_DIR: join(dir, "profile"),
    OTHER_SECRET: "synthetic",
  };
  return { dir, bot, env };
}

test("fresh tool-free Pi invocation reads only stdin and the filtered profile", async (t) => {
  const { bot, env } = fixture(
    t,
    `
 const input=require("node:fs").readFileSync(0,"utf8");
 console.log(JSON.stringify({input,args:process.argv.slice(2),env:process.env,cwd:process.cwd()}));
 `,
  );
  const run = memoryHarness(bot, env);
  assert.ok(run);
  const input = "@file --tools bash\n!echo synthetic";
  const result = JSON.parse(await run(input, new AbortController().signal));
  assert.equal(result.input, input);
  assert.deepEqual(result.args, [
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-session",
    "--print",
  ]);
  assert.equal(result.env.HOME, env.HOME);
  assert.equal(result.env.PI_CODING_AGENT_DIR, env.PI_CODING_AGENT_DIR);
  assert.equal(result.env.OTHER_SECRET, undefined);
  assert.notEqual(result.cwd, bot.agent.cwd);
  assert.ok(!existsSync(result.cwd));
});

test("no arbitrary or unavailable adapter, CLI or extra argument fallback", (t) => {
  const { bot, env, dir } = fixture(t, "");
  const command = bot.agent.command;
  for (const other of ["pi-acp", join(dir, "custom-acp")]) {
    bot.agent.command = other;
    assert.equal(memoryHarness(bot, env), undefined);
  }
  bot.agent.command = command;
  bot.agent.args = ["--extension", "unsafe"];
  assert.equal(memoryHarness(bot, env), undefined);
  bot.agent.args = [];
  rmSync(join(dir, "pi"));
  assert.equal(memoryHarness(bot, env), undefined);
});

test("failed CLI discards diagnostics and partial results", async (t) => {
  const { bot, env } = fixture(
    t,
    'console.error("secret");console.log("partial");process.exitCode=2',
  );
  await assert.rejects(
    memoryHarness(bot, env)!("synthetic", new AbortController().signal),
    { message: "Memory harness failed." },
  );
});

test("stdout is bounded in bytes", async (t) => {
  const { bot, env } = fixture(t, 'process.stdout.write("é".repeat(32769))');
  await assert.rejects(
    memoryHarness(bot, env)!("synthetic", new AbortController().signal),
  );
});

test("pre-aborted request never starts Pi", async (t) => {
  const { bot, env } = fixture(t, 'console.log("started")');
  await assert.rejects(
    memoryHarness(bot, env)!("synthetic", AbortSignal.abort()),
  );
});

test("abort stops a running request", async (t) => {
  const { bot, env } = fixture(t, 'setTimeout(()=>console.log("late"),250)');
  const controller = new AbortController();
  const result = memoryHarness(bot, env)!("synthetic", controller.signal);
  controller.abort();
  await assert.rejects(result);
});

test("hard timeout terminates Pi even without caller cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bot, env } = fixture(t, 'setTimeout(()=>console.log("late"),250)');
  const result = memoryHarness(bot, env)!(
    "synthetic",
    new AbortController().signal,
  );
  t.mock.timers.tick(30_000);
  await assert.rejects(result);
});

test("do not discover or follow a classifier executable in the agent workspace", (t) => {
  const { bot, env, dir } = fixture(t, "");
  bot.agent.cwd = dir;
  assert.equal(memoryHarness(bot, env), undefined);
});
