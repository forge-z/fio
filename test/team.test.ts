import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { HeadlessChannel } from "../src/channels/headless.js";
import { parseConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import { startTeam, TeamTool } from "../src/team.js";
import {
  FakeChannel,
  fakeBot,
  prompts,
  promptText,
  readAgentLog,
  withDir,
} from "./helpers.js";

const request = (...args: object[]) => "TEAM_TEST: " + JSON.stringify(args);

test("team tags must be a list of strings", () => {
  assert.throws(
    () =>
      parseConfig("bots: [{name: alpha, teams: [1], agent: {command: node}}]", {
        baseDir: process.cwd(),
        env: {},
      }),
    /teams must be a list of strings/,
  );
});

test("team tool delegates asynchronously, persists SQLite state, delivers results back, and blocks loops", async () =>
  withDir("fio-team-test-", async (dir) => {
    const store = new Store(":memory:");
    const channel = Object.assign(new FakeChannel(), { telegramBotId: "7" });
    const relays: Relay[] = [];
    function relay(
      name: string,
      teams: string[],
      gateway = false,
      enabled = true,
    ) {
      const cwd = join(dir, name);
      mkdirSync(cwd);
      const bot = fakeBot(
        cwd,
        { name, teams, enabled, ...(gateway ? {} : { channel: undefined }) },
        gateway ? {} : { FAKE_PROBE_PERMISSION: "1" },
      );
      const instance = new Relay({
        bot,
        store,
        channel: gateway ? channel : new HeadlessChannel(),
        teamPeers: () => relays,
        log: { info() {}, warn() {}, error() {} },
      });
      relays.push(instance);
      return instance;
    }
    const alpha = relay("alpha", ["research", "support"], true);
    const beta = relay("beta", ["research"]);
    const gamma = relay("gamma", ["support"]);
    const other = relay("other", ["Support"]);
    relay("disabled", ["research"], false, false);
    try {
      await Promise.all(
        [alpha, beta, gamma, other].map((item) => item.start()),
      );
      await channel.push("private alpha history");
      await alpha.idle();
      await channel.push(
        request(
          {},
          { bot: "other", task: "unreachable" },
          { bot: "gamma", task: "support task" },
          {
            bot: "beta",
            task: request({ bot: "alpha", task: "re-enter alpha" }),
          },
        ),
      );
      const ack = await channel.waitFor(/Available teammates:/);
      assert.match(ack.text, /Available teammates: beta, gamma/);
      assert.match(ack.text, /No available teammate by that name/);
      assert.match(ack.text, /Delegated task #\d+ to gamma \(open\)/);
      assert.match(ack.text, /Delegated task #\d+ to beta \(open\)/);

      const gammaReply = await channel.waitFor(/Teammate gamma \(task #\d+\):/);
      assert.match(gammaReply.text, /reply 1 to: support task/);
      const betaReply = await channel.waitFor(/Teammate beta \(task #\d+\):/);
      assert.match(betaReply.text, /Team call would create a loop/);

      await Promise.all([alpha, beta, gamma].map((item) => item.idle()));
      const tasks = store.listTeamTasks("alpha", "42");
      assert.equal(tasks.length, 2);
      assert.deepEqual(
        tasks.map((row) => [row.target_bot, row.state]),
        [
          ["gamma", "done"],
          ["beta", "done"],
        ],
      );
      assert.equal(prompts(join(dir, "alpha")).length, 2);
      assert.equal(prompts(join(dir, "other")).length, 0);
      assert.equal(prompts(join(dir, "disabled")).length, 0);
      for (const peer of [beta, gamma]) {
        const bot = peer.botConfig;
        const log = readAgentLog(bot.agent.cwd);
        const opened = log.find((row) => row.method === "session/new")!;
        assert.equal(opened.params.cwd, bot.agent.cwd);
        assert.deepEqual(
          (
            opened.params.mcpServers as Array<{ name: string; args: string[] }>
          ).map(({ name, args }) =>
            name === "fio-memory"
              ? [name, args[args.indexOf("--dir") + 1]]
              : [name],
          ),
          [["fio-memory", bot.memoryDir], ["fio-team"]],
        );
        assert.deepEqual(
          log.find((row) => row.method === "probe/permission")?.params,
          { outcome: "cancelled" },
        );
        const [prompt] = prompts(bot.agent.cwd);
        assert.match(
          promptText(prompt),
          /Task #\d+ delegated by teammate alpha/,
        );
        assert.doesNotMatch(promptText(prompt), /private alpha history/);
        assert.equal(
          store.db
            .prepare("SELECT id FROM sessions WHERE bot = ?")
            .get(bot.name),
          undefined,
        );
      }
    } finally {
      await Promise.all(relays.map((item) => item.stop()));
      store.close();
    }
  }));

test("async delegation does not block the caller and supports status and cancellation", async () =>
  withDir("fio-team-cancel-", async (dir) => {
    const store = new Store(":memory:");
    const channel = Object.assign(new FakeChannel(), { telegramBotId: "7" });
    const relays: Relay[] = [];
    const alphaDir = join(dir, "alpha");
    const slowDir = join(dir, "slow");
    mkdirSync(alphaDir);
    mkdirSync(slowDir);
    const alpha = new Relay({
      bot: fakeBot(alphaDir, { name: "alpha", teams: ["ops"] }),
      store,
      channel,
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    const slow = new Relay({
      bot: fakeBot(
        slowDir,
        { name: "slow", teams: ["ops"], channel: undefined },
        { FAKE_DELAY_MS: "5000" },
      ),
      store,
      channel: new HeadlessChannel(),
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    relays.push(alpha, slow);
    try {
      await Promise.all([alpha.start(), slow.start()]);
      const startedAt = Date.now();
      await channel.push(request({ bot: "slow", task: "long running job" }));
      const ack = await channel.waitFor(/Delegated task #1 to slow \(open\)/);
      assert.ok(
        Date.now() - startedAt < 4000,
        "delegation returned without waiting for slow teammate",
      );
      assert.match(ack.text, /Delegated task #1 to slow \(open\)/);
      assert.equal(store.getTeamTask(1)?.state, "open");

      await channel.push(
        request(
          { action: "status", task_id: 1 },
          { action: "cancel", task_id: 1 },
          { action: "status", task_id: 1 },
        ),
      );
      const cancelled = await channel.waitFor(/Cancelled task #1 for slow/);
      assert.match(cancelled.text, /Task #1 \(slow\): open\./);
      assert.match(cancelled.text, /Task #1 \(slow\): cancelled\./);
      await Promise.all([alpha.idle(), slow.idle()]);
      assert.equal(store.getTeamTask(1)?.state, "cancelled");
      assert.equal(
        channel.sent.some((m) => m.text.includes("Teammate slow (task #1)")),
        false,
      );
    } finally {
      await Promise.all(relays.map((item) => item.stop()));
      store.close();
    }
  }));

test("/stop cancels open async team tasks for the conversation", async () =>
  withDir("fio-team-stop-", async (dir) => {
    const store = new Store(":memory:");
    const channel = Object.assign(new FakeChannel(), { telegramBotId: "7" });
    const relays: Relay[] = [];
    const alphaDir = join(dir, "alpha");
    const slowDir = join(dir, "slow");
    mkdirSync(alphaDir);
    mkdirSync(slowDir);
    const alpha = new Relay({
      bot: fakeBot(alphaDir, { name: "alpha", teams: ["ops"] }),
      store,
      channel,
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    const slow = new Relay({
      bot: fakeBot(
        slowDir,
        { name: "slow", teams: ["ops"], channel: undefined },
        { FAKE_DELAY_MS: "5000" },
      ),
      store,
      channel: new HeadlessChannel(),
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    relays.push(alpha, slow);
    try {
      await Promise.all([alpha.start(), slow.start()]);
      await channel.push(request({ bot: "slow", task: "long job" }));
      await channel.waitFor(/Delegated task #1 to slow \(open\)/);
      await alpha.idle();
      assert.equal(store.getTeamTask(1)?.state, "open");
      await channel.push("/stop");
      const stopped = await channel.waitFor(/^Stopped\.$/);
      assert.equal(stopped.text, "Stopped.");
      await Promise.all([alpha.idle(), slow.idle()]);
      assert.equal(store.getTeamTask(1)?.state, "cancelled");
    } finally {
      await Promise.all(relays.map((item) => item.stop()));
      store.close();
    }
  }));

test("failed async team task records failed state and notifies requesting conversation", async () =>
  withDir("fio-team-fail-", async (dir) => {
    const store = new Store(":memory:");
    const channel = Object.assign(new FakeChannel(), { telegramBotId: "7" });
    const relays: Relay[] = [];
    const alphaDir = join(dir, "alpha");
    const brokenDir = join(dir, "broken");
    mkdirSync(alphaDir);
    mkdirSync(brokenDir);
    const alpha = new Relay({
      bot: fakeBot(alphaDir, { name: "alpha", teams: ["ops"] }),
      store,
      channel,
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    const broken = new Relay({
      bot: fakeBot(
        brokenDir,
        { name: "broken", teams: ["ops"], channel: undefined },
        { FAKE_ERROR: "1" },
      ),
      store,
      channel: new HeadlessChannel(),
      teamPeers: () => relays,
      log: { info() {}, warn() {}, error() {} },
    });
    relays.push(alpha, broken);
    try {
      await Promise.all([alpha.start(), broken.start()]);
      await channel.push(request({ bot: "broken", task: "crash please" }));
      await channel.waitFor(/Delegated task #1 to broken \(open\)/);
      const notice = await channel.waitFor(/Teammate broken failed task #1\./);
      assert.equal(notice.text, "Teammate broken failed task #1.");
      await Promise.all([alpha.idle(), broken.idle()]);
      const row = store.getTeamTask(1);
      assert.equal(row?.state, "failed");
      assert.ok(row?.error);
    } finally {
      await Promise.all(relays.map((item) => item.stop()));
      store.close();
    }
  }));

test("open team tasks are marked failed on store restart", () =>
  withDir("fio-team-restart-", async (dir) => {
    const dbFile = join(dir, "fio.sqlite");
    const first = new Store(dbFile);
    const created = first.createTeamTask({
      originBot: "alpha",
      requesterBot: "alpha",
      chatId: "1",
      channel: "console",
      targetBot: "beta",
      task: "unfinished",
      path: ["alpha", "beta"],
      now: 1000,
    });
    assert.equal(created.state, "open");
    first.close();

    const reopened = new Store(dbFile);
    try {
      const row = reopened.getTeamTask(created.id);
      assert.equal(row?.state, "failed");
      assert.equal(row?.error, "interrupted by restart");
    } finally {
      reopened.close();
    }
  }));

test("teamTask separates text emitted before and after a tool call", async () =>
  withDir("fio-team-gap-", async (dir) => {
    const store = new Store(":memory:");
    const delivered = () =>
      store
        .all<{ text: string }>("SELECT text FROM outbox")
        .map((row) => row.text);
    const bot = fakeBot(
      dir,
      { name: "worker", teams: ["ops"], channel: undefined },
      {
        FAKE_SCRIPT: JSON.stringify([
          "Checking...",
          { tool: "memory_read" },
          "Done.",
        ]),
      },
    );
    const leadPeer = {
      botConfig: fakeBot(dir, { name: "lead", teams: ["ops"] }),
      startTeamTask: () => false,
      cancelTeamTask: () => {},
      acceptsTeamOrigin: () => true,
      async flush() {},
    };
    const relay = new Relay({
      bot,
      store,
      channel: new HeadlessChannel(),
      teamPeers: () => [leadPeer, relay],
      log: { info() {}, warn() {}, error() {} },
    });
    try {
      await relay.start();
      const origin = {
        bot: "lead",
        chatId: "console",
        channel: "console",
        scope: "test",
        senders: ["console"],
        sessionRowId: 1,
      } as const;
      const row = store.createTeamTask({
        originBot: "lead",
        requesterBot: "lead",
        ...origin,
        targetBot: "worker",
        task: "check status",
        path: ["lead", "worker"],
        now: Date.now(),
      });
      const request = {
        id: row.id,
        task: row.task,
        path: ["lead", "worker"],
        origin,
      };
      assert.equal(relay.startTeamTask(request), true);
      assert.equal(relay.startTeamTask(request), false);
      await relay.idle();
      assert.equal(relay.startTeamTask(request), false);
      assert.equal(prompts(dir).length, 1);
      assert.equal(store.getTeamTask(row.id)?.state, "done");
      assert.equal(store.getTeamTask(row.id)?.result, "Checking...\n\nDone.");
      assert.deepEqual(delivered(), [
        `Teammate worker (task #${row.id}):\n\nChecking...\n\nDone.`,
      ]);
    } finally {
      await relay.stop();
      store.close();
    }
  }));

test("team replies preserve output-limited text and report truncation in delivery and status", async (t) => {
  const cap = "x".repeat(12_000);
  const incomplete =
    "\n\n(Reply may be incomplete: the model hit its output limit.)";
  const truncated = "\n\n(Reply truncated to 12,000 characters.)";
  const cases = [
    ["output limit", "partial", "max_tokens", "partial" + incomplete],
    ["exact cap", cap, "end_turn", cap],
    ["over cap", cap + "extra", "end_turn", cap + truncated],
    ["both limits", cap + "extra", "max_tokens", cap + incomplete + truncated],
    ["no partial text", "", "max_tokens", null],
    ["other stop reason", "partial", "refusal", null],
  ] as const;

  for (const [name, text, stop, expected] of cases)
    await t.test(name, async () =>
      withDir("fio-team-reply-", async (dir) => {
        const store = new Store(":memory:");
        const delivered = () =>
          store
            .all<{ text: string }>("SELECT text FROM outbox")
            .map((row) => row.text);
        const origin = {
          bot: "lead",
          chatId: "console",
          channel: "console",
          scope: "test",
          senders: ["console"],
          sessionRowId: 1,
        } as const;
        const lead = {
          botConfig: fakeBot(dir, { name: "lead", teams: ["ops"] }),
          startTeamTask: () => false,
          cancelTeamTask: () => {},
          acceptsTeamOrigin: () => true,
          async flush() {},
        };
        const worker = new Relay({
          bot: fakeBot(
            dir,
            { name: "worker", teams: ["ops"], channel: undefined },
            { FAKE_SCRIPT: JSON.stringify([text, { stop }]) },
          ),
          store,
          channel: new HeadlessChannel(),
          teamPeers: () => [lead, worker],
          log: { info() {}, warn() {}, error() {} },
        });
        const team = new TeamTool(lead.botConfig, store, () => [lead, worker]);
        const signal = new AbortController().signal;
        try {
          await worker.start();
          team.begin(["lead"], origin);
          await team.call(
            "team",
            { bot: "worker", task: "check status" },
            signal,
          );
          await worker.idle();
          const row = store.getTeamTask(1);
          assert.equal(row?.result, expected);
          const status = await team.call("team", { task_id: 1 }, signal);
          if (expected === null) {
            assert.equal(row?.state, "failed");
            assert.deepEqual(delivered(), ["Teammate worker failed task #1."]);
            assert.equal(
              status.content[0]?.text,
              "Task #1 (worker): failed. No completed team reply.",
            );
          } else {
            assert.equal(row?.state, "done");
            assert.deepEqual(delivered(), [
              `Teammate worker (task #1):\n\n${expected}`,
            ]);
            assert.equal(
              status.content[0]?.text,
              `Task #1 (worker): done.\n\n${expected}`,
            );
          }
        } finally {
          await worker.stop();
          store.close();
        }
      }),
    );
});

test("startTeam removes its temporary directory on close", async () => {
  const store = new Store(":memory:");
  try {
    const bot = fakeBot(process.cwd(), { name: "alpha", teams: ["ops"] });
    const bridge = await startTeam(new TeamTool(bot, store, () => []), [
      "noop.js",
    ]);
    const endpoint = bridge.spec.args.at(-1)!;
    const socketDir =
      process.platform === "win32" ? undefined : dirname(endpoint);
    if (socketDir) assert.equal(existsSync(socketDir), true);
    bridge.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (socketDir) assert.equal(existsSync(socketDir), false);
  } finally {
    store.close();
  }
});
