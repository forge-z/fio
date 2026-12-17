import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { Relay, HELP_TEXT } from "../src/relay.js";
import {
  claimAgentRun,
  finishAgentRun,
  createSchedule,
  enqueueDue,
  scheduleHistory,
} from "../src/schedule/schedules.js";
import {
  fakeBot,
  FakeChannel,
  harness,
  prompts,
  promptText,
  readAgentLog,
  T0,
  withDir,
} from "./helpers.js";

const scope = { bot: "test", chat_id: "42", timezone: "UTC" };
const due = T0 + 60000;
const once = { afterMinutes: 1 };
test("local help describes both private scheduling modes", () => {
  assert.match(
    HELP_TEXT,
    /\/crons .*reminders and agent tasks.*private Telegram/i,
  );
});

test("scheduled ACP runs use bot defaults, scoped tools and independent sessions without capturing prompts", () =>
  withDir("fio-run-", async (dir) => {
    const bot = fakeBot(
      dir,
      {
        progressMessages: true,
        mcpServers: [
          { name: "notes", command: "fake-local", args: [], env: {} },
        ],
      },
      { FAKE_OPTIONS: "yes" },
    );
    bot.agent.model = "deep";
    bot.agent.effort = "high";
    const store = new Store(join(dir, "db"));
    const channel = new FakeChannel();
    const relay = new Relay({
      bot,
      channel,
      store,
      now: () => due,
      webSocket: join(dir, "fake-web"),
      env: {},
    });
    try {
      await relay.start();
      store.savePreferences("test", "42", { model: "tiny", effort: "low" });
      const session = store.startSession("test", "42", "live", T0);
      store.saveHandoff(
        "test",
        "42",
        "other",
        "ignored",
        "private handoff",
        T0,
      );
      for (const choices of [{}, { model: "tiny", effort: "low" }])
        createSchedule(store, scope, "USAGE\nsummarize", once, T0, choices);
      await Promise.all([relay.tick(), relay.tick(), relay.tick()]);
      await relay.idle();
      assert.deepEqual(channel.texts(), [
        "reply 1 to: summarize",
        "reply 1 to: summarize",
      ]);
      const log = readAgentLog(dir);
      assert.equal(log.filter((l) => l.method === "session/load").length, 0);
      const sessions = log.filter((l) => l.method === "session/new");
      assert.equal(sessions.length, 2);
      for (const { params } of sessions) {
        assert.equal(params.cwd, dir);
        const servers = params.mcpServers as { name: string; args: string[] }[];
        assert.deepEqual(servers.map((s) => s.name).sort(), [
          "fio-memory",
          "fio-web",
          "notes",
        ]);
        assert.ok(servers[0].args.includes(bot.memoryDir));
      }
      assert.deepEqual(
        log
          .filter((l) => l.method === "session/set_config_option")
          .map((l) => l.params.value),
        ["deep", "high"],
      );
      assert.equal(
        new Set(prompts(dir).map((p) => p.params.sessionId)).size,
        2,
      );
      for (const p of prompts(dir)) {
        assert.doesNotMatch(promptText(p), /private handoff/);
        assert.match(
          promptText(p),
          /If there is nothing to report, reply with exactly NOTHING\./,
        );
      }
      assert.deepEqual(store.activeSession("test", "42"), session);
      assert.deepEqual(store.preferences("test", "42"), {
        model: "tiny",
        effort: "low",
      });
      assert.equal(
        store.all("SELECT * FROM transcripts WHERE cron_id IS NULL").length,
        0,
      );
      assert.equal(store.all("SELECT * FROM schedule_grants").length, 0);
      const [row] = scheduleHistory(store, scope, 1);
      assert.equal(row.state, "succeeded");
      assert.equal(JSON.parse(row.usage!).totalTokens, 1234);
      assert.equal(row.session_id, prompts(dir)[0].params.sessionId);
    } finally {
      await relay.stop();
      store.close();
    }
  }));

for (const [command, protocol, modes, mode, args] of [
  ["agy", "legacy", "default,auto", "auto", ["acp"]],
  ["agy", "config", "default,accept-edits,plan", "accept-edits", ["acp"]],
  ["codex-acp", "config", "default,agent,agent-full-access", "agent", []],
  ["codex-acp", "config", "default,workspace-write", undefined, []],
  ["claude-agent-acp", "legacy", "default,auto,acceptEdits", "auto", []],
  ["claude-agent-acp", "legacy", "default,acceptEdits", "acceptEdits", []],
  ["opencode", "config", "default,build,plan", undefined, ["acp"]],
  ["fio-pi-acp", "", "", undefined, []],
] as const)
  test(`scheduled permissions for ${command} (mode: ${mode ?? "unchanged"}, ${modes || "no modes"})`, () =>
    withDir("fio-cron-approve-", async (dir) => {
      const bot = fakeBot(
        dir,
        { approvals: { timeoutMinutes: 10, antigravityMode: "default" } },
        {
          FAKE_PROBE_PERMISSION: "1",
          FAKE_AGY_MODE: protocol,
          FAKE_SESSION_MODES: modes,
        },
      );
      const path = join(dir, command);
      writeFileSync(
        path,
        `#!/bin/sh\nexec ${[bot.agent.command, ...bot.agent.args]
          .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
          .join(" ")}\n`,
        { mode: 0o700 },
      );
      bot.agent.command = path;
      bot.agent.args = [...args];
      const h = await harness(dir, bot);
      try {
        createSchedule(h.store, scope, "PERMISSION", once, T0, {});
        h.clock.now = due;
        await h.relay.tick();
        const log = readAgentLog(dir);
        assert.deepEqual(
          log.find((l) => l.method === "probe/permission")?.params,
          { outcome: "selected", optionId: "allow" },
        );
        const modeCalls = log.filter((l) =>
          ["session/set_mode", "session/set_config_option"].includes(l.method),
        );
        assert.deepEqual(
          modeCalls.map((l) => l.params.modeId ?? l.params.value),
          mode ? [mode] : [],
        );
        if (mode)
          assert.ok(
            log.indexOf(modeCalls[0]) <
              log.findIndex((l) => l.method === "session/prompt"),
          );
        assert.equal(h.store.all("SELECT 1 FROM approvals").length, 0);
        assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "succeeded");
        assert.deepEqual(h.channel.texts(), ["permission: selected always"]);
      } finally {
        await h.close();
      }
    }));

test("revoked queued tasks never start the agent or send a result", () =>
  withDir("fio-revoked-", async (dir) => {
    const store = new Store(join(dir, "db"));
    createSchedule(store, scope, "private", once, T0, {});
    enqueueDue(store, "test", due, () => true);
    const bot = fakeBot(dir, {
      channel: {
        type: "telegram",
        allowedUserIds: [100],
        tokenEnv: "BOT_TOKEN",
      },
    });
    const h = await harness(dir, bot, { store });
    try {
      await h.relay.idle();
      assert.deepEqual(readAgentLog(dir), []);
      assert.deepEqual(h.channel.texts(), []);
      assert.equal(scheduleHistory(store, scope, 1)[0].state, "failed");
    } finally {
      await h.close();
      store.close();
    }
  }));

for (const [name, env, choices, text, reason] of [
  ["crash", {}, {}, "CRASH", "Agent exited before completing the task."],
  [
    "missing model",
    { FAKE_OPTIONS: "yes" },
    { model: "autopilot" },
    "bad choice",
    "Agent failed during session setup: requested model or effort could not be applied.",
  ],
  [
    "adapter error",
    { FAKE_ERROR: "1" },
    {},
    "credentials",
    "Agent failed during agent turn: invalid parameters.",
  ],
  [
    "unauthenticated harness",
    { FAKE_AUTH_REQUIRED: "1" },
    {},
    "credentials",
    "Agent failed during session setup: authentication required.",
  ],
  [
    "failed tool without final output",
    {
      FAKE_UPDATES: JSON.stringify([
        {
          sessionUpdate: "tool_call",
          toolCallId: "exec",
          title: "synthetic-secret",
          kind: "execute",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "exec",
          status: "failed",
          rawOutput: "synthetic-secret",
        },
      ]),
    },
    {},
    "task",
    "Agent returned no final response after a failed execute tool call.",
  ],
] as const)
  test(
    "scheduled " + name + " fails safely without retry or partial output",
    () =>
      withDir("fio-fail-", async (dir) => {
        const h = await harness(
          dir,
          fakeBot(
            dir,
            {
              mcpServers: [
                {
                  name: "test",
                  command: "fake-local",
                  args: [],
                  env: { TEST: "synthetic-secret" },
                },
              ],
            },
            env,
          ),
        );
        try {
          createSchedule(h.store, scope, text, once, T0, choices);
          h.clock.now = due;
          await h.relay.tick();
          await h.relay.tick();
          const history = scheduleHistory(h.store, scope, 1);
          assert.equal(history.length, 1);
          assert.equal(history[0].state, "failed");
          assert.ok(history[0].error);
          assert.equal(history[0].error, reason);
          assert.equal(h.channel.sent.length, 1);
          assert.match(h.channel.texts()[0], /failed/i);
          assert.doesNotMatch(
            JSON.stringify([h.channel.sent, history, h.logs]),
            /synthetic-secret|partial |CRASH|bad choice/,
          );
          assert.equal(
            prompts(dir).length,
            choices.model || name === "unauthenticated harness" ? 0 : 1,
          );
        } finally {
          await h.close();
        }
      }),
  );

for (const [response, incomplete, state] of [
  ["  NOTHING \n", false, "silent"],
  ["NOTHING.", false, "succeeded"],
  ["nothing", false, "succeeded"],
  ["NOTHING", true, "failed"],
  ["  ", false, "failed"],
  ["the original prompt", false, "failed"],
] as const)
  test(
    "scheduled response " + JSON.stringify(response) + " ends " + state,
    () =>
      withDir("fio-output-", async (dir) => {
        const h = await harness(
          dir,
          fakeBot(
            dir,
            {},
            { FAKE_RESPONSE: response, FAKE_INCOMPLETE: incomplete ? "1" : "" },
          ),
        );
        try {
          createSchedule(h.store, scope, "the original prompt", once, T0, {});
          h.clock.now = due;
          await h.relay.tick();
          const [row] = scheduleHistory(h.store, scope, 1);
          assert.equal(row.state, state);
          if (state === "failed") {
            assert.equal(h.channel.sent.length, 1);
            assert.match(h.channel.texts()[0], /failed/i);
            assert.ok(row.error);
          } else if (state === "silent") {
            assert.deepEqual(h.channel.texts(), []);
            assert.equal(row.error, null);
          } else assert.deepEqual(h.channel.texts(), [response.trim()]);
        } finally {
          await h.close();
        }
      }),
  );

test("restart waits for scheduled work and shutdown stops the running process without replay", () =>
  withDir("fio-stop-", async (dir) => {
    const store = new Store(join(dir, "db"));
    const h = await harness(dir, fakeBot(dir), { store });
    try {
      createSchedule(store, scope, "SLOW", once, T0, {});
      h.clock.now = due;
      const tick = h.relay.tick();
      for (let i = 0; i < 200 && !prompts(dir).length; i++)
        await new Promise((r) => setTimeout(r, 15));
      assert.equal(prompts(dir).length, 1);
      assert.equal(h.relay.isIdle, false);
      await h.relay.stop();
      await tick;
      assert.equal(h.relay.isIdle, true);
      assert.equal(h.relay.liveAgents(), 0);
      assert.equal(h.channel.sent.length, 0);
      const [run] = scheduleHistory(store, scope, 1);
      assert.equal(run.state, "uncertain");
      assert.equal(run.error, "Task interrupted during shutdown.");
    } finally {
      await h.close();
      store.close();
    }
  }));

test("a crashed agent records a safe, specific failure", () =>
  withDir("fio-crashed-cron-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      createSchedule(h.store, scope, "CRASH", once, T0, {});
      h.clock.now = due;
      await h.relay.tick();
      const [run] = scheduleHistory(h.store, scope, 1);
      assert.equal(run.state, "failed");
      assert.equal(run.error, "Agent exited before completing the task.");
      assert.equal(run.result, null);
      assert.deepEqual(h.channel.texts(), [
        "Agent task #1 failed. Check /crons history.",
      ]);
    } finally {
      await h.close();
    }
  }));

test("non-Telegram offline retry leaves queued Telegram work alone", (t) =>
  withDir("fio-retry-", async (dir) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await harness(
      dir,
      fakeBot(dir, { channel: { type: "console" } }),
    );
    try {
      await h.relay.idle();
      createSchedule(h.store, scope, "brief", once, T0, {});
      enqueueDue(h.store, "test", due, () => true);
      h.channel.offline = true;
      h.store.enqueue("test", "console", "retry");
      await h.relay.flush();
      h.channel.offline = false;
      t.mock.timers.tick(15000);
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), ["retry"]);
      assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "queued");
    } finally {
      await h.close();
    }
  }));

test("a hung task times out and releases the worker for another schedule", (t) =>
  withDir("fio-hung-", async (dir) => {
    const h = await harness(
      dir,
      fakeBot(
        dir,
        { smartCronTimeoutMinutes: { 1: 30 } },
        { FAKE_SLOW_TOOL: "1" },
      ),
    );
    try {
      const wait = (ms: number) =>
        new Promise((resolve) => realTimer(resolve, ms));
      const realTimer = setTimeout;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      createSchedule(h.store, scope, "SLOW", once, T0, {});
      createSchedule(h.store, scope, "next", once, T0, {});
      h.clock.now = due;
      const tick = h.relay.tick();

      for (let i = 0; i < 200 && !prompts(dir).length; i++) await wait(15);
      assert.equal(prompts(dir).length, 1);
      t.mock.timers.tick(15 * 60_000);
      assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "running");
      await wait(50);
      t.mock.timers.tick(15 * 60_000);
      await tick;
      assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "failed");
      assert.match(
        scheduleHistory(h.store, scope, 1)[0].error!,
        /^Agent task timed out after 30 min\. Last tool: execute \(\d+ ms, still running\)\.$/,
      );
      assert.equal(scheduleHistory(h.store, scope, 2)[0].state, "succeeded");
      assert.deepEqual(
        h.store
          .all<{ timeout_minutes: number | null }>(
            "SELECT timeout_minutes FROM agent_runs ORDER BY id",
          )
          .map((run) => run.timeout_minutes),
        [30, null],
      );
      assert.equal(prompts(dir).length, 2);
    } finally {
      await h.close();
    }
  }));

test("bot-wide Smart Cron timeout applies to all schedules and respects per-schedule overrides", () =>
  withDir("fio-bot-timeout-", async (dir) => {
    const botWide = await harness(
      dir,
      fakeBot(dir, { smartCronTimeoutMinutes: 30 }),
    );
    try {
      createSchedule(botWide.store, scope, "first", once, T0, {});
      createSchedule(botWide.store, scope, "second", once, T0, {});
      botWide.clock.now = due;
      await botWide.relay.tick();
      assert.deepEqual(
        botWide.store
          .all<{ timeout_minutes: number | null }>(
            "SELECT timeout_minutes FROM agent_runs ORDER BY id",
          )
          .map((run) => run.timeout_minutes),
        [30, 30],
      );
    } finally {
      await botWide.close();
    }

    await withDir("fio-bot-timeout-map-", async (dir2) => {
      const mixed = await harness(
        dir2,
        fakeBot(dir2, { smartCronTimeoutMinutes: { default: 25, 1: 45 } }),
      );
      try {
        createSchedule(mixed.store, scope, "first", once, T0, {});
        createSchedule(mixed.store, scope, "second", once, T0, {});
        mixed.clock.now = due;
        await mixed.relay.tick();
        assert.deepEqual(
          mixed.store
            .all<{ timeout_minutes: number | null }>(
              "SELECT timeout_minutes FROM agent_runs ORDER BY id",
            )
            .map((run) => run.timeout_minutes),
          [45, 25],
        );
      } finally {
        await mixed.close();
      }
    });
  }));

test("shutdown can interrupt a task still initializing its harness", () =>
  withDir("fio-start-", async (dir) => {
    const bot = fakeBot(dir);
    bot.agent.args = ["-e", "setTimeout(()=>process.exit(1),2500)"];
    const h = await harness(dir, bot);
    try {
      createSchedule(h.store, scope, "wait", once, T0, {});
      h.clock.now = due;
      const tick = h.relay.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scheduleHistory(h.store, scope, 1)[0].state, "running");
      const start = Date.now();
      await h.relay.stop();
      await tick;
      assert.ok(Date.now() - start < 1500, "shutdown waited for initialize");
    } finally {
      await h.close();
    }
  }));

test("only the owning Telegram scheduler can recover running tasks and in-flight deliveries", () =>
  withDir("fio-owner-", async (dir) => {
    const bot = fakeBot(dir);
    const h = await harness(dir, bot);
    const file = h.store.file;
    try {
      await h.relay.idle();
      const schedule = createSchedule(
        h.store,
        scope,
        "work",
        { cron: "* * * * *" },
        T0,
        {},
      );
      enqueueDue(h.store, "test", due, () => true);
      const run = claimAgentRun(h.store, "test", due)!;
      const other = new Store(file);
      const rival = new Relay({
        bot,
        store: other,
        channel: new FakeChannel(),
      });
      try {
        assert.equal(
          scheduleHistory(other, scope, schedule.id)[0].state,
          "running",
        );
        await assert.rejects(rival.start(), /scheduler/i);
        enqueueDue(other, "test", due + 60_000, () => true);
        assert.equal(claimAgentRun(other, "test", due + 60000), undefined);
        assert.ok(
          finishAgentRun(h.store, "test", run, due + 60001, {
            result: "report",
          }),
        );
        assert.ok(
          !finishAgentRun(h.store, "test", run, due + 60001, {
            result: "duplicate",
          }),
        );
        h.store.run("UPDATE outbox SET state='sending'");
        const consoleStore = new Store(file);
        try {
          assert.ok(
            consoleStore.get("SELECT 1 FROM outbox WHERE state='sending'"),
          );
        } finally {
          consoleStore.close();
        }
      } finally {
        await rival.stop();
        other.close();
      }
    } finally {
      await h.close();
    }
    const restarted = await harness(dir, bot);
    try {
      await restarted.relay.idle();
      assert.deepEqual(restarted.channel.texts(), []);
      assert.equal(
        scheduleHistory(restarted.store, scope, 1)[0].delivery,
        "uncertain",
      );
    } finally {
      await restarted.close();
    }
  }));
