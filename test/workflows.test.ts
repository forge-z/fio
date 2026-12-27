import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { botDefaults, parseConfig, type FioConfig } from "../src/config.js";
import { workflowOutput } from "../src/workflows/cli.js";
import { access, type Request } from "../src/workflows/store.js";
import { withDir } from "./helpers.js";

const hour = 3_600_000;
const t0 = Date.UTC(2030, 0, 1);
const at = (hours: number) => new Date(t0 + hours * hour).toISOString();
const start = {
  action: "start" as const,
  goal: "Sample",
  steps: ["Count"],
  review: { criterion: "Two rows", due: at(1) },
};
const verify = {
  action: "verify",
  source: "Fixture",
  finding: "Counted two rows",
} as const;

function fixture(dir: string) {
  const config: FioConfig = {
    dataDir: dir,
    bots: [botDefaults("demo", dir)],
    mcpPrivateHosts: [],
  };
  return (request: Request, hours = 0) =>
    access(config, "demo", request, () => t0 + hours * hour);
}

test("compiled workflows CLI persists a private board, not a relay session, and refuses stale or cross-bot actions", async () => {
  await withDir("fio-workflows-", async (dir) => {
    const file = join(dir, "test.yaml");
    writeFileSync(
      file,
      `bots:
  - name: alpha
    channel: {type: console}
    agent: {command: unused}
  - name: beta
    channel: {type: console}
    agent: {command: unused}
`,
    );
    const env = { FIO_CONFIG: file, FIO_DATA_DIR: dir };
    const cli = async (args: string[], data?: unknown, error?: RegExp) => {
      const result = workflowOutput(
        args,
        env,
        Readable.from([Buffer.from(JSON.stringify(data ?? {}))]),
      );
      if (error) {
        await assert.rejects(result, (err: Error) => {
          assert.match(err.message, error);
          assert.doesNotMatch(err.message, /sentinel|Fixture|Counted/);
          return true;
        });
        return;
      }
      return JSON.parse(await result);
    };
    const bot = ["--bot", "alpha"];
    const write = (
      action: string,
      rev: number,
      input?: unknown,
      error?: RegExp,
    ) => cli([action, ...bot, "--rev", String(rev)], input, error);
    await cli(["status", "--bot", "unknown"], undefined, /--bot/);
    await cli(["status", ...bot, "--bot", "beta"], undefined, /Invalid/);
    await cli(["status", ...bot, "--chat", "sentinel"], undefined, /Invalid/);
    await cli(["advance", ...bot], undefined, /--rev/);
    assert.equal(existsSync(join(dir, ".workflows")), false);
    assert.equal((await cli(["status", ...bot])).revision, 0);
    const plan = {
      goal: "Synthetic",
      steps: ["Draft", "Count"],
      criterion: "sentinel",
      due: new Date(Date.now() + hour).toISOString(),
    };
    await write("start", 0, { ...plan, steps: [" "] }, /non-empty/);
    await write("start", 0, { ...plan, steps: Array(21).fill("x") }, /1 to 20/);
    await write("start", 0, { ...plan, goal: "sentinel\u001b" }, /single-line/);
    await write("start", 0, { ...plan, approval: true }, /Invalid/);
    const child = spawnSync(
      process.execPath,
      [resolve("dist/main.js"), "workflows", "start", ...bot, "--rev", "0"],
      {
        cwd: dir,
        encoding: "utf8",
        env,
        input: JSON.stringify(plan),
        timeout: 15000,
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { bot: "alpha", revision: 1 });
    assert.equal((await cli(["review", ...bot])).review.criterion, "sentinel");
    const other = await cli(["status", "--bot", "beta", "--config", file]);
    assert.equal(other.revision, 0);
    assert.equal(other.task, null);
    assert.equal(other.review.status, "none");
    await cli(
      ["advance", "--bot", "beta", "--rev", "0"],
      undefined,
      /No checklist/,
    );
    const evidence = { source: verify.source, finding: verify.finding };
    await write("verify", 1, evidence, /reported/);
    await write("advance", 1);
    await write("advance", 1, undefined, /Stale/);
    const status = await cli(["status", ...bot]);
    assert.equal(status.task.reported, 1);
    assert.equal(status.task.next, "Count");
    assert.equal(status.review.status, "pending");
    await write("advance", 2);
    assert.equal((await cli(["review", ...bot])).review.status, "unverified");
    await write("verify", 3, { ...evidence, source: " " }, /non-empty/);
    await write("verify", 3, evidence);
    await write("verify", 4, evidence, /unverified/);
    const review = (await cli(["review", ...bot])).review;
    assert.equal(review.status, "verified");
    assert.equal(review.evidence.finding, verify.finding);
    for (const view of ["status", "due"])
      assert.doesNotMatch(
        JSON.stringify(await cli([view, ...bot])),
        /sentinel|Fixture|Counted/,
      );
    await write("clear-review", 4);
    assert.equal((await cli(["status", ...bot])).task.status, "reported");
    await write("follow", 5, { title: "Check again", due: plan.due });
    const due = await cli(["due", ...bot]);
    assert.equal(due.followUps[0].title, "Check again");
    await cli([
      "snooze",
      ...bot,
      "--rev",
      "6",
      "--id",
      String(due.followUps[0].id),
    ]);
    assert.deepEqual((await cli(["due", ...bot])).followUps, []);
    assert.equal(existsSync(join(dir, "fio.sqlite")), false);
    const privateDir = join(dir, ".workflows");
    assert.equal(statSync(privateDir).mode & 0o777, 0o700);
    assert.equal(
      statSync(join(privateDir, "owner.sqlite")).mode & 0o777,
      0o600,
    );
    chmodSync(privateDir, 0o755);
    await cli(["status", ...bot], undefined, /permissions/);
  });
});

test("deadline, late owner finding, and expiry on stale access survive reopen; no verification after replacement", async () => {
  await withDir("fio-workflows-", async (dir) => {
    const run = fixture(dir);
    run({ revision: 0, input: start });
    run({ revision: 1, input: { action: "advance" } });
    assert.equal(run("review", 1).review?.overdue, true);
    run({ revision: 2, input: verify }, 1.5);
    assert.equal(run("review", 1.5).review?.late, true);
    assert.throws(
      () => run({ revision: 3, input: { action: "clear" } }, 2),
      /Stale/,
    );
    // Reopening with an earlier clock must not resurrect expired data.
    assert.deepEqual(run("review"), {
      bot: "demo",
      revision: 4,
      review: { status: "expired" },
    });
    assert.doesNotMatch(
      readFileSync(join(dir, ".workflows", "owner.sqlite"), "latin1"),
      /Two rows|Fixture|Counted/,
    );
    assert.throws(() => run({ revision: 4, input: verify }), /live unverified/);
    run({ revision: 4, input: start });
    run({ revision: 5, input: { action: "cancel" } });
    assert.equal(run("review").review?.status, "unknown");
    assert.throws(() => run({ revision: 6, input: verify }), /reported/);
    run({
      revision: 6,
      input: { action: "start", goal: "Next", steps: ["Read"] },
    });
    run({ revision: 7, input: { action: "advance" } });
    assert.throws(() => run({ revision: 2, input: verify }), /Stale/);
    assert.throws(() => run({ revision: 8, input: verify }), /live unverified/);
    assert.equal(run("review").review?.status, "none");
  });
});

test("manual follow-ups use lead time, snooze without moving the deadline and stay independent of task signals", async () => {
  await withDir("fio-workflows-", async (dir) => {
    const run = fixture(dir);
    const follow = {
      action: "follow",
      title: "Reply",
      due: at(6),
      lead: 4,
    } as const;
    run({ revision: 0, input: follow });
    run({
      revision: 1,
      input: { action: "start", goal: "Synthetic", steps: ["First"] },
    });
    run({ revision: 2, input: { action: "block", note: "Need fixture" } });
    assert.equal(run("due").signal, "blocked");
    assert.doesNotMatch(JSON.stringify(run("due")), /First|fixture|Synthetic/);
    assert.throws(
      () => run({ revision: 3, input: { action: "advance" } }),
      /Resume/,
    );
    assert.throws(() => run({ revision: 3, input: start }), /Finish/);
    run({ revision: 3, input: { action: "dismiss" } });
    assert.deepEqual(run("due", 1).followUps, []);
    assert.throws(
      () => run({ revision: 4, input: { action: "snooze", id: 1 } }, 1),
      /not ready/,
    );
    assert.equal(run("due", 2).followUps?.[0].id, 1);
    run({ revision: 4, input: { action: "snooze", id: 1 } }, 3);
    assert.equal(run("due", 6).signal, null);
    assert.deepEqual(run("due", 6).followUps, []);
    assert.equal(run("due", 7).followUps?.[0].due, at(6));
    assert.equal(run("due", 7).followUps?.[0].overdue, true);
    run({ revision: 5, input: { action: "done", id: 1 } }, 7);
    run({ revision: 6, input: { action: "resume" } }, 7);
    run({ revision: 7, input: { action: "pause" } }, 7);
    assert.equal(run("due", 31).signal, null);
    run({ revision: 8, input: { action: "resume" } }, 31);
    assert.equal(run("due", 55).signal, "stalled");
    run({ revision: 9, input: { action: "note", note: "Inspected" } }, 55);
    assert.equal(run("due", 55).signal, null);
    run({ revision: 10, input: { action: "clear" } }, 55);
    assert.equal(run("status", 55).revision, 11);
    assert.deepEqual(run("status", 55).followUps, []);
  });
});

test("strict UTC bounds and private storage", async () => {
  await withDir("fio-workflows-", async (dir) => {
    const run = fixture(dir);
    for (const due of [
      at(0),
      at(25),
      "2030-01-01T01:00",
      "2030-01-01T02:00+01:00",
      "2030-01-01T24:00Z",
    ])
      assert.throws(
        () =>
          run({
            revision: 0,
            input: { ...start, review: { ...start.review, due } },
          }),
        /UTC/,
      );
    for (let i = 0; i < 12; i++)
      run({
        revision: i,
        input: { action: "follow", title: "Test", due: at(2), lead: 0 },
      });
    assert.throws(
      () =>
        run({
          revision: 12,
          input: { action: "follow", title: "Extra", due: at(1), lead: 0 },
        }),
      /limit 12/,
    );
    assert.equal(run("status").revision, 12);
  });
  await withDir("fio-workflows-", async (dir) => {
    assert.throws(
      () =>
        parseConfig(
          "bots: [{name: demo, channel: {type: console}, agent: {command: unused, cwd: .workflows}}]",
          { baseDir: dir, dataDir: dir, env: {} },
        ),
      /overlaps private Fio storage/,
    );
    const bot = botDefaults("demo", dir);
    bot.agent.cwd = dir;
    assert.throws(
      () =>
        access(
          { dataDir: dir, bots: [bot], mcpPrivateHosts: [] },
          bot.name,
          "status",
        ),
      /overlap/,
    );
    symlinkSync(dir, join(dir, ".workflows"));
    assert.throws(() => fixture(dir)("status"), /permissions/);
    assert.equal(existsSync(join(dir, "owner.sqlite")), false);
  });
});
