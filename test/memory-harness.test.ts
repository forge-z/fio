import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { botDefaults } from "../src/config.js";
import { resolveMemoryHarness } from "../src/memory/harness.js";
import {
  completed,
  invocation,
  ReviewFailure,
} from "../src/memory/reviewer.js";

const memoryHarness = (...args: Parameters<typeof resolveMemoryHarness>) =>
  resolveMemoryHarness(...args).run;

test("Claude review never falls back to the default endpoint for a provider override", () => {
  const { agent } = botDefaults("fake", "/workspace");
  const key = { ANTHROPIC_API_KEY: "synthetic" };
  const custom = { ...key, ANTHROPIC_BASE_URL: "https://provider.invalid" };
  agent.env = key;
  assert.equal(
    invocation("claude", agent, key, "/tmp")?.env.ANTHROPIC_API_KEY,
    key.ANTHROPIC_API_KEY,
  );
  assert.equal(invocation("claude", agent, custom, "/tmp"), undefined);
  agent.env = custom;
  assert.equal(invocation("claude", agent, key, "/tmp"), undefined);
});

test("Claude review applies supported effort and declines unknown levels", () => {
  const { agent } = botDefaults("fake", "/workspace");
  agent.env = { ANTHROPIC_API_KEY: "synthetic" };
  agent.effort = "high";
  const options = invocation("claude", agent, agent.env, "/tmp");
  assert.ok(options);
  const index = options.args.indexOf("--effort");
  assert.ok(index >= 0);
  assert.equal(options.args[index + 1], "high");
  agent.effort = "unknown";
  assert.equal(invocation("claude", agent, agent.env, "/tmp"), undefined);
});

test("Claude success requires the assistant to finish with end_turn", () => {
  const read = (stop_reason?: string) =>
    completed(
      "claude",
      [
        {
          type: "system",
          subtype: "init",
          tools: [],
          plugins: [],
          mcp_servers: [],
          skills: [],
        },
        {
          type: "assistant",
          message: { stop_reason, content: [{ type: "text", text: "[]" }] },
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "[]",
          permission_denials: [],
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
  assert.equal(read("end_turn"), "[]");
  for (const reason of ["refusal", "max_tokens", "tool_use", undefined])
    assert.equal(read(reason), undefined);
});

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

test("an npx bot can use an explicitly installed reviewer without launching npx", async (t) => {
  const { dir, bot, env } = fixture(t, "process.stdout.write('[]');");
  bot.agent.command = "npx";
  bot.agent.args = ["-y", "@agentclientprotocol/codex-acp@2.16.1"];
  assert.match(resolveMemoryHarness(bot, env).reason!, /launcher.*Auto/);
  bot.memoryReview = join(dir, "pi");
  const review = resolveMemoryHarness(bot, env);
  assert.ok(review.run);
  assert.equal(
    await review.run("synthetic", new AbortController().signal),
    "[]",
  );
  bot.memoryReview = "off";
  assert.match(resolveMemoryHarness(bot, env).reason!, /disabled in bot setup/);
  bot.memoryReview = join(dir, "missing", "pi");
  assert.match(
    resolveMemoryHarness(bot, env).reason!,
    /missing or inaccessible/,
  );
  bot.memoryReview = join(dir, "pi");
  bot.agent.cwd = dir;
  assert.match(
    resolveMemoryHarness(bot, env).reason!,
    /outside the bot workspace/,
  );
  bot.agent.cwd = join(dir, "workspace");
  bot.memoryReview = join(dir, "codex");
  bot.agent.env.OPENAI_API_KEY = "${OPENAI_API_KEY}";
  assert.match(
    resolveMemoryHarness(bot, { ...env, OPENAI_API_KEY: "synthetic" }).reason!,
    /Codex review requires CLI profile login/,
  );
});

test("Claude review and selection require a configured, resolved key", (t) => {
  const { dir, bot, env } = fixture(t, "");
  bot.agent.command = join(dir, "claude-agent-acp");
  for (const path of [bot.agent.command, join(dir, "claude")])
    writeFileSync(path, "", { mode: 0o700 });
  const keyed = { ...env, ANTHROPIC_API_KEY: "synthetic" };
  assert.equal(memoryHarness(bot, keyed), undefined);
  assert.equal(invocation("claude", bot.agent, keyed, dir), undefined);
  bot.agent.env = { ANTHROPIC_API_KEY: "${TEST_KEY}" };
  for (const missing of [
    env,
    { ...env, ANTHROPIC_API_KEY: "  " },
    { ...env, ...bot.agent.env },
  ]) {
    assert.equal(memoryHarness(bot, missing), undefined);
    assert.equal(invocation("claude", bot.agent, missing, dir), undefined);
  }
  assert.ok(memoryHarness(bot, keyed)?.rank);
});

test("Codex review and selection reject routing overrides before and after resolution", async (t) => {
  const { dir, bot, env } = fixture(t, "");
  bot.agent.command = join(dir, "codex-acp");
  for (const path of [bot.agent.command, join(dir, "codex")])
    writeFileSync(path, "", { mode: 0o700 });
  const restricted = JSON.stringify({
    sandbox_mode: "read-only",
    approval_policy: "never",
    web_search: "disabled",
    mcp_servers: {},
    features: { hooks: false, shell_tool: false },
  });
  const overrides: Record<string, string>[] = [
    { OPENAI_BASE_URL: "https://provider.invalid" },
    { CODEX_MODEL_PROVIDER: "custom" },
    { CODEX_CONFIG: "${MISSING}" },
    { CODEX_CONFIG: '{"model_provider":"custom"}' },
    { CODEX_CONFIG: '{"model_providers":{"openai":{"base_url":"custom"}}}' },
    { CODEX_CONFIG: '{"features":{"hooks":true}}' },
  ];
  for (const override of overrides) {
    bot.agent.env = override;
    assert.equal(memoryHarness(bot, env), undefined);
    assert.equal(invocation("codex", bot.agent, env, dir), undefined);
    bot.agent.env = {};
    const resolved = { ...env, ...override };
    assert.equal(memoryHarness(bot, resolved), undefined);
    assert.equal(invocation("codex", bot.agent, resolved, dir), undefined);
  }
  bot.agent.env = { CODEX_CONFIG: restricted };
  const safe = { ...env, ...bot.agent.env };
  const runner = memoryHarness(bot, safe);
  assert.ok(runner?.rank);
  const marker = join(dir, "started");
  writeFileSync(
    join(dir, "codex"),
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
  );
  const profile = join(dir, ".codex");
  mkdirSync(profile);
  writeFileSync(join(profile, "config.toml"), 'model_provider = "custom"');
  assert.equal(memoryHarness(bot, safe), undefined);
  await assert.rejects(runner.rank("synthetic", new AbortController().signal));
  assert.ok(!existsSync(marker));
});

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

test("reviewer authentication failures expose only a fixed diagnostic", async (t) => {
  const { bot, env } = fixture(
    t,
    'console.error("No API key found for provider synthetic-private");process.exitCode=1',
  );
  await assert.rejects(
    memoryHarness(bot, env)!("synthetic", new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof ReviewFailure);
      assert.match(error.detail, /Authentication failed/);
      assert.doesNotMatch(error.detail, /synthetic-private/);
      return true;
    },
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

for (const [adapter, cli] of [
  ["codex-acp", "codex"],
  ["claude-agent-acp", "claude"],
]) {
  test(`isolated ${cli} review accepts only a tool-free completed turn`, async (t) => {
    const { dir, bot, env } = fixture(t, "");
    bot.agent.command = join(dir, adapter);
    writeFileSync(bot.agent.command, "#!/bin/sh\nexit 1", { mode: 0o700 });
    const log = join(dir, "review");
    writeFileSync(
      join(dir, cli),
      `#!${process.execPath}
const fs=require("node:fs");
const input=fs.readFileSync(0,"utf8");
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({cwd:process.cwd(),env:process.env,args:process.argv.slice(2),input}));
const emit=x=>console.log(JSON.stringify(x));
if("${cli}"==="codex"){
 if(!fs.statSync(process.env.CODEX_HOME,{throwIfNoEntry:false})?.isDirectory())process.exit(1);
 emit({type:"thread.started", thread_id:"synthetic"});
 emit({type:"turn.started"});
 if(input==="permission")emit({type:"permission.requested"});
 if(input==="mcp")emit({type:"item.completed",item:{type:"mcp_tool_call"}});
 if(input==="tool")emit({type:"item.started",item:{type:"command_execution"}});
 emit({type:"item.completed",item:{type:"agent_message",text:"[]"}});
 if(input!=="partial")emit({type:"turn.completed"});
}else{
 emit({type:"system",subtype:"init",tools:input==="tool"?["Read"]:[],plugins:input==="plugin"?["x"]:[],mcp_servers:input==="mcp"?["x"]:[],skills:[]});
 emit({type:"assistant",message:{stop_reason:"end_turn",content:[{type:"text",text:"[]"}]}});
 if(input!=="partial")emit({type:"result",subtype:"success",is_error:false,result:"[]",permission_denials:input==="permission"?["x"]:[]});
}`,
      { mode: 0o700 },
    );
    if (cli === "claude") bot.agent.env = { ANTHROPIC_API_KEY: "synthetic" };
    const runner = memoryHarness(bot, {
      ...env,
      ...bot.agent.env,
      NODE_OPTIONS: "synthetic",
      CODEX_HOME: join(dir, ".codex"),
      CLAUDE_CONFIG_DIR: dir,
    });
    assert.ok(runner);
    const run = (text: string) => runner(text, new AbortController().signal);
    assert.equal(await run("synthetic"), "[]");
    const {
      cwd,
      env: child,
      args,
      input,
    } = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(input, "synthetic");
    assert.ok(!existsSync(cwd));
    assert.notEqual(cwd, bot.agent.cwd);
    assert.ok(child.HOME && child.HOME !== dir);
    assert.equal(child.OTHER_SECRET, undefined);
    assert.equal(child.NODE_OPTIONS, undefined);
    assert.equal(child.PI_CODING_AGENT_DIR, undefined);
    if (cli === "codex") {
      assert.equal(child.CODEX_HOME, join(dir, ".codex"));
      for (const flag of [
        "--ignore-user-config",
        "--ephemeral",
        "--json",
        "read-only",
        "features.shell_tool=false",
        "features.plugins=false",
        "features.request_permissions_tool=false",
        "project_doc_max_bytes=0",
        "mcp_servers={}",
      ])
        assert.ok(args.includes(flag), flag);
    } else {
      assert.equal(child.ANTHROPIC_API_KEY, "synthetic");
      assert.notEqual(child.CLAUDE_CONFIG_DIR, dir);
      for (const flag of [
        "--bare",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "dontAsk",
      ])
        assert.ok(args.includes(flag), flag);
      assert.equal(args[args.indexOf("--tools") + 1], "");
    }
    await assert.rejects(run("tool"));
    await assert.rejects(run("partial"));
    await assert.rejects(run("mcp"));
    await assert.rejects(run("permission"));
    if (cli === "claude") await assert.rejects(run("plugin"));
    bot.agent.args = ["--unsafe"];
    assert.equal(memoryHarness(bot, { ...env, ...bot.agent.env }), undefined);
  });
}

for (const [scenario, config, resolved] of [
  [
    "resolved key",
    { OPENAI_API_KEY: "${OPENAI_API_KEY}" },
    { OPENAI_API_KEY: "synthetic" },
  ],
  ["unresolved profile", { CODEX_HOME: "${MISSING}" }, {}],
  ["unresolved custom key", { OPENAI_API_KEY: "${MISSING}" }, {}],
] as const)
  test("Codex identity cannot fall back on " + scenario, (t) => {
    const { dir, bot, env } = fixture(t, "");
    bot.agent.command = join(dir, "codex-acp");
    for (const path of [bot.agent.command, join(dir, "codex")])
      writeFileSync(path, "", { mode: 0o700 });
    bot.agent.env = { OPENAI_API_KEY: "${OPENAI_API_KEY}" };
    assert.ok(memoryHarness(bot, env)?.rank);
    bot.agent.env = config;
    assert.equal(memoryHarness(bot, { ...env, ...resolved }), undefined);
    assert.equal(
      invocation("codex", bot.agent, { ...env, ...resolved }, dir),
      undefined,
    );
  });

test("Codex rejects a profile alias of HOME rather than silently changing login", (t) => {
  const { dir, bot, env } = fixture(t, "");
  bot.agent.command = join(dir, "codex-acp");
  for (const path of [bot.agent.command, join(dir, "codex")])
    writeFileSync(path, "", { mode: 0o700 });
  for (const CODEX_HOME of [dir, dir + "/."]) {
    bot.agent.env = { CODEX_HOME };
    assert.equal(memoryHarness(bot, { ...env, CODEX_HOME }), undefined);
    assert.equal(
      invocation("codex", bot.agent, { ...env, CODEX_HOME }, dir),
      undefined,
    );
  }
});
