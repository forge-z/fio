import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { AcpAgent } from "../src/agents/acp.js";
import { applyChoices, type Choices } from "../src/agents/options.js";
import { administer } from "../src/bots.js";
import { listenRestart } from "../src/restart.js";
import { withDir } from "./helpers.js";

// Root s applies and restarts; listen like a running Fio would.
async function listen(t: TestContext, file: string) {
  const server = await listenRestart(file, join(file, "../data"), () =>
    Promise.resolve(),
  );
  t.after(() => server.close());
}

test("guided Harness goes straight to model and thinking, refreshes effort and discards on back", async (t) => {
  await withDir("fio-guided-agent-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const original = stringify({
      bots: [
        {
          name: "demo",
          channel: { type: "console" },
          agent: { command: "fixture" },
        },
      ],
    });
    writeFileSync(file, original);
    let model = "tiny",
      effort = "low",
      closes = 0;
    const configs = () => [
      {
        id: "model",
        type: "select" as const,
        name: "Model",
        currentValue: model,
        options: ["tiny", "deep"].map((value) => ({ value, name: value })),
      },
      {
        id: "thought_level",
        type: "select" as const,
        name: "Thinking",
        currentValue: effort,
        options: (model === "tiny" ? ["low"] : ["low", "high"]).map(
          (value) => ({ value, name: value }),
        ),
      },
    ];
    const start = t.mock.method(AcpAgent, "start", async () => ({
      async newSession(_cwd: string, servers: unknown[]) {
        assert.deepEqual(servers, []);
        return { sessionId: "test", configOptions: configs() };
      },
      configs,
      choose(_id: string, choices: Choices) {
        return applyChoices(configs(), choices, async (id, value) => {
          if (id === "model") model = value;
          else effort = value;
          return configs();
        });
      },
      async closeSession() {
        closes++;
      },
      async close() {},
    }));
    const output: string[] = [];
    t.mock.method(console, "log", (line: string) => output.push(line));
    await listen(t, file);
    // Root 2 Bots, 2 Edit bot, 1 demo; then bots s and root s.
    const run = async (...inputs: string[]) => {
      const answers = ["2", "2", "1", ...inputs, "s", "s"];
      await administer(
        file,
        async () => {
          const input = answers.shift();
          assert.notEqual(input, undefined);
          return input!;
        },
        async () => {
          throw new Error("Unexpected secret prompt");
        },
      );
      assert.deepEqual(answers, []);
    };
    // Opening the editor alone never starts the agent.
    await run("b");
    assert.equal(start.mock.callCount(), 0);
    // Enter keeps the harness and goes straight to model, then thinking.
    await run("2", "", "2", "", "b");
    assert.equal(closes, 2);
    assert.equal(readFileSync(file, "utf8"), original);
    await run("6", "2", "", "2", "2", "s");
    assert.equal(closes, 4);
    assert.equal(
      readdirSync(dir).filter((name) => name.startsWith("fio.yaml.bak-"))
        .length,
      1,
    );
    assert.deepEqual(parse(readFileSync(file, "utf8")).bots[0].agent, {
      command: "fixture",
      model: "deep",
      effort: "high",
    });
    assert.match(output.join("\n"), /2 - "deep"[\s\S]*2 - "high"/);
    assert.equal(start.mock.callCount(), 4);
  });
});

test("guided discovery reports ACP stages and sanitized failures only after choosing Harness", async (t) =>
  withDir("fio-options-", async (dir) => {
    const file = join(dir, "fio.yaml");
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "coder",
            channel: { type: "console" },
            agent: { command: "fixture" },
          },
        ],
      }),
    );
    const lines: string[] = [];
    t.mock.method(console, "log", (msg: string) => lines.push(msg));
    let failStart = false;
    t.mock.method(AcpAgent, "start", async () => {
      if (failStart) throw new Error("private diagnostic");
      return {
        async newSession() {
          throw new Error("private diagnostic");
        },
        async close() {},
      };
    });
    async function run(...inputs: string[]) {
      lines.length = 0;
      const answers = ["2", "2", "1", ...inputs, "b", "b", "s"];
      async function ask() {
        assert.ok(answers.length);
        return answers.shift()!;
      }
      await administer(file, ask, ask);
      assert.deepEqual(answers, []);
      return lines.join("\n");
    }
    assert.doesNotMatch(await run(), /initialize|session\/new/);
    const session = await run("2", "");
    assert.doesNotMatch(session, /private diagnostic/);
    assert.match(
      session,
      /initialize.*session\/new.*failed during session\/new/is,
    );
    // A failed model probe skips thinking instead of starting again.
    assert.equal(session.match(/failed during/gi)?.length, 1);
    failStart = true;
    const start = await run("2", "");
    assert.match(start, /failed during initialize/i);
    assert.doesNotMatch(start, /session\/new|private diagnostic/);
  }));

test("failed model validation identifies the correct stage and closes without leaking diagnostics", async (t) =>
  withDir("fio-choice-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const original = stringify({
      bots: [
        {
          name: "coder",
          channel: { type: "console" },
          agent: { command: "fixture" },
        },
      ],
    });
    writeFileSync(file, original);
    const lines: string[] = [];
    t.mock.method(console, "log", (msg: string) => lines.push(msg));
    t.mock.method(AcpAgent, "start", async () => ({
      async newSession() {
        return { sessionId: "private-id" };
      },
      configs() {
        return [
          { id: "model", type: "select", options: [{ value: "advertised" }] },
        ];
      },
      async choose() {
        throw new Error("private diagnostic");
      },
      async closeSession() {
        lines.push("session closed");
      },
      async close() {
        lines.push("agent stopped");
      },
    }));
    const answers = ["2", "2", "1", "2", "", "1", "b", "b", "s"];
    async function ask() {
      assert.ok(answers.length);
      return answers.shift()!;
    }
    await administer(file, ask, ask);
    assert.deepEqual(answers, []);
    const output = lines.join("\n");
    assert.match(
      output,
      /Checking model.*Closing ACP.*session closed.*failed during option validation.*agent stopped/is,
    );
    assert.doesNotMatch(output, /private|failed during session\/new/i);
    assert.equal(readFileSync(file, "utf8"), original);
  }));

// OpenCode stalls on choices made in an ACP process left idle at the menu.
// Discovery must be fully closed before asking; the choice is confirmed in a
// fresh process and session under the same command, profile and cwd.
function opencode(t: TestContext, dir: string) {
  const state = {
    fresh: "confirm" as "confirm" | "unconfirmed" | "unadvertised",
    events: [] as string[],
    starts: [] as Array<Record<string, unknown>>,
    output: [] as string[],
  };
  t.mock.method(console, "log", (line: string) => state.output.push(line));
  t.mock.method(AcpAgent, "start", async (opts: Record<string, unknown>) => {
    const n = state.starts.push(opts);
    const mode = n > 1 ? state.fresh : "confirm";
    let model = "go/flash",
      effort = "low";
    const configs = () => [
      {
        id: "model",
        type: "select" as const,
        name: "Model",
        currentValue: model,
        options: (mode === "unadvertised"
          ? ["go/flash"]
          : ["go/flash", "go/pro"]
        ).map((value) => ({ value, name: value })),
      },
      {
        id: "thought_level",
        type: "select" as const,
        name: "Thinking",
        currentValue: effort,
        options: (model === "go/pro" ? ["low", "high"] : ["low"]).map(
          (value) => ({ value, name: value }),
        ),
      },
    ];
    state.events.push(`start ${n}`);
    return {
      async newSession(cwd: string, servers: unknown[]) {
        assert.equal(cwd, opts.cwd);
        assert.deepEqual(servers, []);
        state.events.push(`session ${n}`);
        return { sessionId: `s${n}`, configOptions: configs() };
      },
      configs,
      choose(_id: string, choices: Choices) {
        state.events.push(`choose ${n} ${JSON.stringify(choices)}`);
        return applyChoices(configs(), choices, async (id, value) => {
          if (mode === "confirm") {
            if (id === "model") model = value;
            else effort = value;
          }
          return configs();
        });
      },
      async closeSession(id: string) {
        state.events.push(`closeSession ${n} ${id}`);
      },
      async close() {
        state.events.push(`close ${n}`);
      },
    };
  });
  const file = join(dir, "fio.yaml");
  let listening = false;
  // Edit the bot, keep its harness, then answer model and thinking.
  async function run(agent: Record<string, unknown>, ...inputs: string[]) {
    const original = stringify({
      bots: [{ name: "oc", channel: { type: "console" }, agent }],
    });
    writeFileSync(file, original);
    if (!listening) await listen(t, file);
    listening = true;
    state.events.length = state.starts.length = state.output.length = 0;
    const answers = ["2", "2", "1", "2", "", ...inputs, "s", "s"];
    await administer(
      file,
      async (prompt: string) => {
        if (/^(Model|Thinking) \(Enter/.test(prompt)) state.events.push("ask");
        const input = answers.shift();
        assert.notEqual(input, undefined);
        return input!;
      },
      async () => {
        throw new Error("Unexpected secret prompt");
      },
    );
    assert.deepEqual(answers, []);
    return { original, saved: readFileSync(file, "utf8") };
  }
  // Discovery and confirmation of one option share the exact profile and cwd;
  // each option probe may use its own temporary discovery workspace.
  const sameProfile = (starts = 2, [x, y] = [0, 1]) => {
    assert.equal(state.starts.length, starts);
    const [a] = state.starts;
    for (const b of state.starts)
      for (const key of ["command", "args", "env"])
        assert.deepEqual(b[key], a[key], key);
    assert.equal(state.starts[y].cwd, state.starts[x].cwd);
  };
  return { state, run, sameProfile };
}

const managedOpencode = (dir: string) =>
  join(
    dir,
    "data",
    "harnesses",
    "opencode",
    "node_modules",
    ".bin",
    "opencode",
  );

test("OpenCode model: discovery closed before asking, exact choice confirmed in a fresh process", async (t) =>
  withDir("fio-opencode-model-", async (dir) => {
    const { state, run, sameProfile } = opencode(t, dir);
    for (const command of ["opencode", managedOpencode(dir)]) {
      const { saved } = await run({ command, args: ["acp"] }, "2", "", "s");
      assert.deepEqual(state.events, [
        "start 1",
        "session 1",
        "closeSession 1 s1",
        "close 1",
        "ask",
        "start 2",
        "session 2",
        'choose 2 {"model":"go/pro"}',
        "closeSession 2 s2",
        "close 2",
        // Thinking is listed by a fresh process with the new model.
        "start 3",
        "session 3",
        'choose 3 {"model":"go/pro"}',
        "closeSession 3 s3",
        "close 3",
        "ask",
      ]);
      sameProfile(3);
      assert.deepEqual(parse(saved).bots[0].agent, {
        command,
        args: ["acp"],
        model: "go/pro",
      });
    }
  }));

test("OpenCode effort: model checked in discovery, effort confirmed with model in a fresh process", async (t) =>
  withDir("fio-opencode-effort-", async (dir) => {
    const { state, run, sameProfile } = opencode(t, dir);
    const command = managedOpencode(dir);
    const { saved } = await run(
      { command, args: ["acp"], model: "go/pro" },
      "",
      "2",
      "s",
    );
    assert.deepEqual(state.events, [
      "start 1",
      "session 1",
      "closeSession 1 s1",
      "close 1",
      "ask",
      "start 2",
      "session 2",
      'choose 2 {"model":"go/pro"}',
      "closeSession 2 s2",
      "close 2",
      "ask",
      "start 3",
      "session 3",
      'choose 3 {"model":"go/pro","effort":"high"}',
      "closeSession 3 s3",
      "close 3",
    ]);
    sameProfile(3, [1, 2]);
    assert.deepEqual(parse(saved).bots[0].agent, {
      command,
      args: ["acp"],
      model: "go/pro",
      effort: "high",
    });
  }));

test("OpenCode rejects choices the fresh session does not advertise or confirm", async (t) =>
  withDir("fio-opencode-reject-", async (dir) => {
    const { state, run, sameProfile } = opencode(t, dir);
    for (const [fresh, message] of [
      ["unadvertised", /not advertised/],
      ["unconfirmed", /not confirmed/],
    ] as const) {
      state.fresh = fresh;
      const { original, saved } = await run(
        { command: "opencode", args: ["acp"] },
        "2",
        "b",
      );
      assert.deepEqual(state.events.slice(0, 6), [
        "start 1",
        "session 1",
        "closeSession 1 s1",
        "close 1",
        "ask",
        "start 2",
      ]);
      assert.equal(state.events.at(-1), "close 2");
      assert.equal(state.events.filter((e) => e.startsWith("start")).length, 2);
      sameProfile();
      assert.match(state.output.join("\n"), message);
      assert.equal(saved, original);
    }
  }));

test("OpenCode cancel at the menu starts no second process and keeps config", async (t) =>
  withDir("fio-opencode-cancel-", async (dir) => {
    const { state, run } = opencode(t, dir);
    // Enter at model and at thinking: one discovery each, never a confirmation.
    const { original, saved } = await run(
      { command: "opencode", args: ["acp"], model: "go/pro" },
      "",
      "",
      "b",
    );
    assert.deepEqual(state.events.slice(-3), [
      "closeSession 2 s2",
      "close 2",
      "ask",
    ]);
    assert.equal(state.starts.length, 2);
    assert.ok(!state.events.some((e) => /effort/.test(e)));
    assert.equal(saved, original);
  }));
