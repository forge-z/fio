import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { stringify } from "yaml";
import { Store } from "../src/store.js";
import { SECRET, STDIO_MCP } from "./fixtures/mcp-fakes.js";
import { TSX, withDir } from "./helpers.js";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const unclassified =
  "Cause unavailable: unclassified stored diagnostic (details omitted).";

test("doctor checks per-bot skill readiness without running binaries or printing body and env values", () =>
  withDir("fio-doctor-skills-", async (dir) => {
    const root = join(dir, "data", "skills", "release-notes");
    const bin = join(dir, "bin");
    mkdirSync(root, { recursive: true });
    mkdirSync(bin);
    writeFileSync(
      join(root, "SKILL.md"),
      "---\nname: release-notes\ndescription: Draft release notes.\nmetadata:\n  requires-bins: publishing-tool\n  requires-env: RELEASE_PROJECT\n---\nPrivate body marker.\n",
    );
    writeFileSync(
      join(bin, "publishing-tool"),
      '#!/bin/sh\necho ran > "$0.ran"\nexit 1\n',
      { mode: 0o700 },
    );
    const bot = { teams: ["ops"], agent: { command: process.execPath } };
    writeFileSync(
      join(dir, "fio.yaml"),
      stringify({
        bots: [
          {
            ...bot,
            name: "writer",
            skills: { enabled: true, catalog: ["release-notes"] },
            agent: {
              ...bot.agent,
              env: { PATH: bin, RELEASE_PROJECT: "never-print-this" },
            },
          },
          {
            ...bot,
            name: "reviewer",
            skills: {
              enabled: false,
              catalog: ["release-notes", "missing", "missing"],
            },
            agent: { ...bot.agent, env: { PATH: join(dir, "empty") } },
          },
        ],
      }),
    );
    const json = doctor(dir, ["--json"]);
    assert.equal(json.status, 0, json.stderr);
    assert.doesNotMatch(
      json.stdout,
      /never-print-this|Private body marker|Draft release notes/,
    );
    const [writer, reviewer] = JSON.parse(json.stdout).bots;
    assert.deepEqual(writer.skills, {
      enabled: true,
      entries: [{ name: "release-notes", ready: true, issues: [] }],
    });
    assert.equal(reviewer.skills.enabled, false);
    assert.equal(reviewer.skills.entries[0].ready, false);
    assert.match(
      reviewer.skills.entries[0].issues.join(" "),
      /publishing-tool.*RELEASE_PROJECT/,
    );
    assert.match(
      reviewer.skills.entries[1].issues.join(" "),
      /Install this skill.*duplicate/,
    );
    const text = doctor(dir, []);
    assert.equal(text.status, 0, text.stderr);
    assert.match(
      text.stdout,
      /Skills: enabled \(1 configured\)\n    release-notes: ready/,
    );
    assert.match(text.stdout, /Skills: disabled \(2 configured\)/);
    assert.equal(existsSync(join(bin, "publishing-tool.ran")), false);
  }));

function doctor(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    ["--import", TSX, main, "doctor", ...args],
    {
      cwd,
      env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1", ...env },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

test("doctor lists a bot without a gateway in text and JSON", () =>
  withDir("fio-doctor-headless-", async (dir) => {
    const headless = {
      name: "headless",
      teams: ["ops"],
      agent: { command: process.execPath },
    };
    const telegram = {
      name: "wired",
      agent: headless.agent,
      channel: { type: "telegram", token_env: "WIRED_TOKEN" },
    };
    for (const others of [[], [telegram]]) {
      writeFileSync(
        join(dir, "fio.yaml"),
        stringify({ bots: [headless, ...others] }),
      );
      const json = doctor(dir, ["--json"]);
      assert.equal(json.status, 0, json.stderr);
      const report = JSON.parse(json.stdout);
      assert.equal(report.config.status, "valid");
      assert.deepEqual(report.bots[0], {
        bot: "headless",
        enabled: true,
        configProblems: 0,
        gateway: "none",
        missingEnv: [],
        savedCredentialUnavailable: false,
        status: "checked",
        harness: "responded",
        memoryReview: {
          status: "off",
          reason: "the chat launcher is not supported in Auto mode.",
        },
        mcp: [],
      });
      assert.equal(report.bots.length, 1 + others.length);
      if (others.length)
        assert.deepEqual(report.bots[1].missingEnv, ["WIRED_TOKEN"]);
      const text = doctor(dir, []);
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /Model review: off .* launcher .* Auto mode/);
      assert.match(
        text.stdout,
        /Bot headless \(none\):\n  Missing environment variables: none/,
      );
    }
  }));

test("doctor is paste-safe in both formats and reads live and checkpointed SQLite state", () =>
  withDir("fio-doctor-", async (dir) => {
    const file = join(dir, "custom.yaml");
    const data = join(dir, "state");
    const sqlite = join(data, "fio.sqlite");
    const botName = "Worker";
    const privateText = "private message and OAuth credential " + SECRET;
    mkdirSync(data);
    writeFileSync(
      file,
      stringify({
        mcp_private_hosts: "private.host.example",
        bots: [
          {
            name: botName,
            channel: {
              type: "telegram",
              token_env: "TELEGRAM_BOT_TOKEN",
              allowed_user_ids: [123456789],
            },
            agent: {
              command: process.execPath,
              args: [privateText],
              env: { PROVIDER_TOKEN: "${PROVIDER_TOKEN}" },
            },
            mcp_servers: [
              {
                name: "private-mcp",
                command: process.execPath,
                args: ["--import", TSX, STDIO_MCP, "ok"],
              },
              {
                name: "no-env",
                type: "http",
                url: "https://private.service.example/mcp",
                bearer_env: "MCP_TOKEN",
              },
              {
                name: "crashing",
                command: process.execPath,
                args: ["--import", TSX, STDIO_MCP, "exit"],
                env: { FAKE_SECRET: "${PRESENT}" },
              },
            ],
          },
        ],
      }),
    );
    const since = new Date().toISOString();
    writeFileSync(
      join(data, "readiness.json"),
      JSON.stringify({
        pid: process.pid,
        gateways: {
          [botName]: {
            gateway: "telegram",
            status: "degraded",
            reason: privateText,
            since,
          },
        },
      }),
    );
    const store = new Store(sqlite);
    const now = Date.now();
    try {
      const addRun = store.db.prepare(`INSERT INTO agent_runs
        (bot, chat_id, schedule_id, text, trigger, state, created_at, updated_at, result, error)
        VALUES (?, 'private-chat', 1, ?, 'cron', ?, ?, ?, ?, ?)`);
      for (const [i, [state, error]] of [
        ["failed", privateText],
        ["unverified", "Scheduled read tool: partial result."],
        ["uncertain", "Interrupted while running"],
        ["succeeded", privateText],
      ].entries())
        addRun.run(
          botName,
          privateText,
          state,
          now,
          now + i,
          privateText,
          error,
        );
      const addItem = store.db.prepare(`INSERT INTO outbox
        (bot, chat_id, text, state, created_at, updated_at, result)
        VALUES (?, 'private-chat', ?, ?, ?, ?, ?)`);
      for (const [state, offset] of [
        ["pending", 0],
        ["sending", 0],
        ["sending", 360_000],
        ["sent", 0],
      ] as const)
        addItem.run(
          botName,
          privateText,
          state,
          now - offset,
          now - offset,
          privateText,
        );

      const env = {
        FIO_CONFIG: "wrong.yaml",
        FIO_DATA_DIR: "state",
        PRESENT: SECRET,
      };
      const result = doctor(dir, ["--json", "--config", file], env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.config, {
        status: "valid",
        mcpPrivateHosts: { status: "valid", count: 1 },
      });
      assert.deepEqual(report.readiness, {
        status: "present",
        gateways: [
          {
            bot: botName,
            gateway: "telegram",
            status: "degraded",
            reason: "recorded detail withheld",
            since,
          },
        ],
      });
      assert.equal(report.sqlite.status, "readable");
      assert.deepEqual(
        report.sqlite.runs.recent.map(
          ({ state, error }: { state: string; error: string }) => [
            state,
            error,
          ],
        ),
        [
          ["uncertain", "Interrupted while running"],
          ["unverified", "Scheduled read tool: partial result."],
          ["failed", unclassified],
        ],
      );
      assert.deepEqual(
        report.sqlite.outbox.items.map(
          ({ id, status }: { id: number; status: string }) => [id, status],
        ),
        [
          [3, "stuck"],
          [1, "pending"],
        ],
      );
      assert.equal(report.sqlite.outbox.pending, 1);
      assert.equal(report.sqlite.outbox.sending, 2);
      assert.equal(report.sqlite.outbox.stuck, 1);
      assert.deepEqual(report.bots[0].missingEnv, [
        "MCP_TOKEN",
        "PROVIDER_TOKEN",
        "TELEGRAM_BOT_TOKEN",
      ]);
      assert.equal(report.bots[0].harness, "responded");
      assert.deepEqual(report.bots[0].mcp, [
        { server: 1, state: "connected", tools: 2 },
        { server: 2, state: "setup" },
        { server: 3, state: "failed" },
      ]);
      assert.equal(
        store.db.prepare("SELECT state FROM outbox WHERE id=3").get()?.state,
        "sending",
      );
      assert.doesNotMatch(
        result.stdout,
        /private[-.]|private message|do-not-leak|123456789/i,
      );
    } finally {
      store.db.close();
    }
    const before = readFileSync(sqlite);
    const names = readdirSync(data).sort();
    const result = doctor(dir, [], {
      FIO_CONFIG: file,
      FIO_DATA_DIR: "state",
      PRESENT: SECRET,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /fio\.sqlite: readable/);
    assert.match(result.stdout, /Outbox: 1 pending, 2 sending \(1 stuck/);
    assert.match(result.stdout, /MCP #1: connected \(2 tools\)/);
    assert.match(result.stdout, /Bot Worker \(telegram\): degraded/);
    assert.match(result.stdout, /^Bot Worker \(telegram\):$/m);
    assert.doesNotMatch(
      result.stdout,
      /private[-.]|private message|do-not-leak|123456789/i,
    );
    assert.deepEqual(readFileSync(sqlite), before);
    assert.deepEqual(readdirSync(data).sort(), names);
  }));

test("doctor reports fixed Smart Cron errors without dynamic notices or raw details", () =>
  withDir("fio-doctor-crons-", async (dir) => {
    const cases = [
      [
        "Scheduled chat is no longer authorized.",
        "Scheduled chat is no longer authorized.",
      ],
      [
        "Scheduled tool permission denied.",
        "Scheduled tool permission denied.",
      ],
      ["Empty agent response", "Empty agent response"],
      ["Agent request timed out.", "Agent request timed out."],
      ["Agent session setup failed.", "Agent session setup failed."],
      [
        "Agent stopped before completing the turn: max_tokens.",
        "Agent stopped before completing the turn: max_tokens.",
      ],
      [
        `Could not run the task: authentication required.\n\n${SECRET}`,
        "Could not run the task: authentication required.",
      ],
      [`Could not run the task: ${SECRET}.`, unclassified],
      [`Agent stopped before completing the turn: ${SECRET}.`, unclassified],
      [null, null],
    ] as const;
    const store = new Store(join(dir, "fio.sqlite"));
    try {
      for (const [id, [error]] of cases.entries()) {
        store.run(
          `INSERT INTO agent_runs
             (bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at,error)
           VALUES ('test','chat',1,'task','manual','failed',?,?,?)`,
          id,
          id,
          error,
        );
      }
    } finally {
      store.close();
    }

    const report = doctor(dir, ["--json"], { FIO_DATA_DIR: dir });
    assert.equal(report.status, 0, report.stderr);
    assert.deepEqual(
      JSON.parse(report.stdout).sqlite.runs.recent.map(
        (run: { error: string | null }) => run.error,
      ),
      cases.map(([, expected]) => expected).reverse(),
    );
    assert.ok(!report.stdout.includes(SECRET));
  }));

test("doctor exposes overdue runs and safe timeout metadata without exposing tool data", () =>
  withDir("fio-doctor-cron-timeout-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const now = Date.now();
    const timeout =
      "Agent task timed out after 30 min. Last tool: execute (1234 ms, still running).";
    try {
      for (const [id, state, age, minutes, reason] of [
        [1, "running", 16, null, null],
        [2, "running", 16, 30, null],
        [3, "running", 31, 30, null],
        [4, "queued", 31, null, null],
        [5, "failed", 1, 30, timeout + "\n\n" + SECRET],
        [
          6,
          "failed",
          1,
          30,
          "Agent task timed out after 30 min. Last tool: " +
            SECRET +
            " (500 ms).",
        ],
        [7, "silent", 2, null, null],
        [8, "failed", 2, null, "Scheduled execute tool: execution failed."],
        [
          9,
          "failed",
          2,
          null,
          "Could not run the task. Check the agent and its configuration.",
        ],
        [
          10,
          "failed",
          2,
          null,
          "Agent failed during agent turn: invalid parameters.",
        ],
      ] as const)
        store.run(
          `INSERT INTO agent_runs
             (id,bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at,timeout_minutes,error,duration_ms)
           VALUES (?,'test','chat',?,'task','manual',?,?,?,?,?,?)`,
          id,
          id,
          state,
          now - age * 60_000,
          now - age * 60_000,
          minutes,
          reason,
          state === "silent" ? 60_000 : null,
        );
    } finally {
      store.close();
    }
    const env = { FIO_DATA_DIR: dir };
    const result = doctor(dir, ["--json"], env);
    assert.equal(result.status, 0, result.stderr);
    const { recent, overdue } = JSON.parse(result.stdout).sqlite.runs;
    assert.deepEqual(
      overdue.map((run: { id: number }) => run.id),
      [3, 1],
    );
    assert.deepEqual(
      recent.map((run: { error: string }) => run.error),
      [
        "Agent task timed out after 30 min.",
        timeout,
        "Agent failed during agent turn: invalid parameters.",
        "Harness request failed (the original failure was not recorded).",
        "Harness reported a failed execute tool call (no tool error detail was recorded).",
      ],
    );
    assert.ok(!result.stdout.includes(SECRET));
    const rendered = doctor(dir, [], env);
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.match(rendered.stdout, /#3 still running past its timeout/);
    assert.doesNotMatch(rendered.stdout, /#7 \(schedule #7\)|\bsilent\b/);
    assert.ok(rendered.stdout.includes(timeout));
  }));

test("doctor reports missing files without creating them, and sanitizes invalid config and arguments", () =>
  withDir("fio-doctor-missing-", async (dir) => {
    const missing = doctor(dir, ["--json"]);
    assert.equal(missing.status, 0, missing.stderr);
    const report = JSON.parse(missing.stdout);
    assert.equal(report.config.status, "missing");
    assert.equal(report.readiness.status, "missing");
    assert.equal(report.sqlite.status, "missing");
    assert.deepEqual(readdirSync(dir), []);

    writeFileSync(
      join(dir, "fio.yaml"),
      `mcp_private_hosts: https://${SECRET}.example/mcp\nbots: []\n`,
    );
    const invalid = doctor(dir, ["--json"]);
    assert.equal(invalid.status, 0, invalid.stderr);
    assert.equal(
      JSON.parse(invalid.stdout).config.mcpPrivateHosts.status,
      "invalid",
    );
    assert.ok(!invalid.stdout.includes(SECRET));

    const badFlag = doctor(dir, [`--${SECRET}`]);
    assert.equal(badFlag.status, 1);
    assert.match(badFlag.stderr, /^Usage: fio doctor /);
    assert.ok(!badFlag.stderr.includes(SECRET));
  }));
