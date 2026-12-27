import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test } from "node:test";
import { botDefaults, type BotConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import { workflowOutput } from "../src/workflows/cli.js";
import { checkNotices } from "../src/workflows/notices.js";
import { access, type Request } from "../src/workflows/store.js";
import { FakeChannel, withDir } from "./helpers.js";

const hour = 3_600_000;
const t0 = Date.UTC(2030, 0, 1, 8);
const at = (hours: number) => new Date(t0 + hours * hour).toISOString();
const watch = { action: "watch", botId: 123, ownerId: 42 } as const;
const start = {
  action: "start" as const,
  goal: "private goal",
  steps: ["private step"],
  review: { criterion: "private evidence", due: at(1) },
};
const follow = (hours: number, lead = 0) => ({
  action: "follow" as const,
  title: "private title",
  due: at(hours),
  lead,
});

function fixture(dir: string) {
  const telegram = {
    type: "telegram" as const,
    tokenEnv: "UNUSED",
    allowedUserIds: [42],
  };
  const bot: BotConfig = {
    ...botDefaults("desk", dir),
    channel: telegram,
    timezone: "UTC",
  };
  const config = { bots: [bot], dataDir: dir, mcpPrivateHosts: [] };
  const channel = Object.assign(new FakeChannel(), { telegramBotId: "123" });
  const logs: string[] = [];
  const clock = { now: t0 };
  const stop = new AbortController();
  const host = {
    ...config,
    bot,
    channel,
    stop: stop.signal,
    now: () => clock.now,
    busy: () => false,
    log: { info() {}, error() {}, warn: (line: string) => logs.push(line) },
  };
  const run = (request: Request) => access(config, bot.name, request, host.now);
  const edit = (revision: number, input: Exclude<Request, string>["input"]) =>
    run({ revision, input });
  const check = async (hours: number) => {
    clock.now = t0 + hours * hour;
    await checkNotices(host);
  };
  return { bot, telegram, channel, logs, host, stop, clock, run, edit, check };
}

test("brief ranks at most three, keeps evidence local to review, and distinguishes reported progress", () =>
  withDir("fio-brief-", async (dir) => {
    const { edit, run, check } = fixture(dir);
    edit(0, start);
    edit(1, { action: "block", note: "private note" });
    edit(2, follow(4, 4));
    edit(3, follow(1));
    edit(4, follow(1));
    assert.equal(run("brief").nextAttentionAt, at(1));
    await check(1);
    const brief = run("brief");
    assert.equal(brief.count, 4);
    assert.equal(brief.nextAttentionAt, null);
    assert.deepEqual(brief.top, [
      { kind: "blocked" },
      { kind: "overdue", id: 4, due: at(1) },
      { kind: "overdue", id: 5, due: at(1) },
    ]);
    assert.equal(brief.review?.overdue, true);
    assert.equal(brief.progress?.reported, 0);
    assert.doesNotMatch(JSON.stringify(brief), /private/);
    edit(5, { action: "dismiss" });
    assert.equal(run("brief").top?.[2]?.kind, "ready");
    edit(6, { action: "resume" });
    assert.equal(run("brief").nextAttentionAt, at(25));
    edit(7, { action: "advance" });
    assert.equal(run("brief").review?.status, "unverified");
    assert.equal(run("brief").nextAttentionAt, null);
    assert.equal(run("brief").progress?.reported, 1);
    await check(2);
    assert.equal(run("brief").review?.status, "expired");
    assert.equal(run("brief").revision, 9);
  }));

test("legacy boards have no watch; an existing checkpoint can stall during a new window", () =>
  withDir("fio-watch-legacy-", async (dir) => {
    const { edit, run, check, channel, logs } = fixture(dir);
    await check(-23);
    edit(0, { ...start, review: undefined });
    edit(1, follow(1));
    edit(2, follow(2, 4));
    const db = new DatabaseSync(join(dir, ".workflows", "owner.sqlite"));
    try {
      db.exec("DROP TABLE watches"); // Original boards-only schema.
      await check(0);
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='watches'").get(),
        undefined,
      );
      assert.deepEqual(logs, []);
      assert.equal(channel.sent.length, 0);
    } finally {
      db.close();
    }
    edit(3, watch);
    await check(1);
    assert.match(channel.sent[0].text, /review: 2/);
    assert.deepEqual(
      run("brief").top?.map((entry) => entry.kind),
      ["overdue", "stalled", "ready"],
    );
    edit(4, { action: "dismiss" });
    await check(6);
    assert.equal(channel.sent.length, 1);
  }));

test("watch requires explicit numeric IDs, one owner, and a fresh revision; unwatch works offline", () =>
  withDir("fio-watch-cli-", async (dir) => {
    const file = join(dir, "config.yaml");
    const setup = (channel: string) =>
      writeFileSync(
        file,
        `bots:\n  - name: desk\n    channel: {${channel}}\n    agent: {command: unused}\n`,
      );
    const cli = async (
      action: string,
      rev?: string,
      data: unknown = { botId: 123, ownerId: 42 },
    ) =>
      JSON.parse(
        await workflowOutput(
          [action, "--bot", "desk", ...(rev ? ["--rev", rev] : [])],
          { FIO_CONFIG: file, FIO_DATA_DIR: dir },
          Readable.from([Buffer.from(JSON.stringify(data))]),
        ),
      );
    for (const spec of [
      "type: console",
      "type: telegram, allowed_user_ids: [42, 7]",
      "type: telegram, allowed_user_ids: [7]",
    ]) {
      setup(spec);
      await assert.rejects(cli("watch", "0"), /sole allowed owner/);
    }
    setup("type: telegram, allowed_user_ids: [42]");
    assert.deepEqual((await cli("brief")).watch, { status: "off" });
    await assert.rejects(cli("watch"), /--rev/);
    await assert.rejects(
      cli("watch", "0", { botId: "private", ownerId: 42 }),
      /Invalid/,
    );
    await assert.rejects(
      cli("watch", "0", { botId: 123, ownerId: 42, chat: 7 }),
      /Invalid/,
    );
    assert.deepEqual(await cli("watch", "0"), { bot: "desk", revision: 1 });
    assert.equal((await cli("brief")).watch.status, "enabled");
    await assert.rejects(cli("watch", "1"), /Unwatch/);
    await assert.rejects(cli("unwatch", "0"), /Stale/);
    setup("type: console");
    await cli("unwatch", "1");
    assert.deepEqual((await cli("brief")).watch, { status: "off" });
  }));

test("only new ready items count; quiet hours, active turns, changed identity and unsupported channels defer", () =>
  withDir("fio-watch-", async (dir) => {
    const { host, edit, run, check, channel, telegram, bot } = fixture(dir);
    await check(0);
    assert.equal(existsSync(join(dir, ".workflows")), false);
    edit(0, follow(1, 4));
    await check(0);
    edit(1, watch);
    await check(0);
    edit(2, start);
    edit(3, { action: "block", note: "private note" });
    edit(4, follow(1));
    bot.timezone = "America/New_York";
    await check(1);
    bot.timezone = "UTC";
    bot.channel = { ...telegram, statusQuietHours: { start: 8, end: 10 } };
    await check(1);
    bot.channel = telegram;
    for (const ids of [[], [7], [7, 42]]) {
      telegram.allowedUserIds = ids;
      await check(1);
    }
    telegram.allowedUserIds = [42];
    channel.telegramBotId = "124";
    await check(1);
    channel.telegramBotId = "123";
    host.busy = () => true;
    await check(1);
    host.busy = () => false;
    await checkNotices({
      ...host,
      channel: Object.assign(new FakeChannel("console"), {
        telegramBotId: "123",
      }),
    });
    assert.equal(run("brief").watch?.attempts, 0);
    await check(1);
    assert.deepEqual(channel.sent, [
      {
        chatId: "42",
        text: "New workflow items for review: 2. Check fio workflows brief locally.",
        replyTo: undefined,
      },
    ]);
    await check(5);
    assert.equal(channel.sent.length, 1);
    // Only CLI access, not a relay claim, expires evidence.
    assert.equal(run("brief").revision, 6);
    assert.equal(run("brief").review?.status, "expired");
  }));

test("commit before send: revocation, interrupted handoff and uncertain delivery cannot replay on reopen", async () => {
  for (const mode of [
    "unwatch",
    "busy",
    "shutdown",
    "owner",
    "bot",
    "delivery",
  ]) {
    await withDir("fio-watch-claim-", async (dir) => {
      const { host, edit, check, channel, run, logs, telegram, stop } =
        fixture(dir);
      edit(0, watch);
      edit(1, follow(1));
      let calls = 0;
      host.busy = () => {
        if (++calls !== 2) return false;
        if (mode === "unwatch") edit(2, { action: "unwatch" });
        if (mode === "busy") return true;
        if (mode === "shutdown") stop.abort();
        if (mode === "owner") telegram.allowedUserIds = [7];
        if (mode === "bot") channel.telegramBotId = "124";
        return false;
      };
      channel.offline = mode === "delivery";
      await check(1);
      assert.equal(channel.sent.length, 0, mode);
      assert.equal(logs.length, mode === "delivery" ? 1 : 0, mode);
      if (mode !== "unwatch") assert.equal(run("brief").watch?.attempts, 1);
      const restarted = fixture(dir);
      await restarted.check(6);
      assert.equal(restarted.channel.sent.length, 0, mode);
    });
  }
});

test("a lost receipt consumes a single claim, even across another check and restart", () =>
  withDir("fio-watch-receipt-", async (dir) => {
    const { edit, check, channel, logs } = fixture(dir);
    edit(0, watch);
    edit(1, follow(1));
    const handoff = channel.sendText.bind(channel);
    channel.sendText = async (...args) => {
      await handoff(...args);
      throw new Error("uncertain private error");
    };
    await Promise.all([check(1), check(1)]);
    assert.equal(channel.sent.length, 1);
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], /private/);
    const restarted = fixture(dir);
    await restarted.check(5);
    assert.equal(restarted.channel.sent.length, 0);
    assert.equal(restarted.run("brief").watch?.attempts, 1);
  }));

test("snooze permits a new grouped attempt, not a quota reset; restart, clear or edits never renew a watch", () =>
  withDir("fio-watch-cap-", async (dir) => {
    const { bot, edit, run, check, channel } = fixture(dir);
    edit(0, watch);
    edit(1, follow(1, 4));
    await check(0);
    edit(2, { action: "snooze", id: 2 });
    edit(3, follow(2));
    await check(3.99);
    assert.equal(channel.sent.length, 1);
    await check(4);
    assert.match(channel.sent[1].text, /review: 2/);
    edit(4, follow(8));
    await check(8);
    assert.equal(run("brief").watch?.status, "spent");
    edit(5, { action: "clear" });
    assert.equal(run("brief").watch?.status, "off");
    edit(6, watch);
    edit(7, follow(10));
    assert.equal(run("brief").watch?.attempts, 0);
    bot.timezone = "America/New_York"; // Still daytime 4h after attempt three.
    await check(12);
    assert.equal(channel.sent.length, 3);
    bot.timezone = "UTC";
    await check(24);
    assert.equal(channel.sent.length, 4);
    edit(8, follow(25));
    const restarted = fixture(dir);
    await restarted.check(32);
    assert.equal(restarted.channel.sent.length, 0);
    assert.equal(restarted.run("brief").watch?.status, "expired");
    await restarted.check(30); // An earlier clock must not revive a window.
    assert.equal(restarted.channel.sent.length, 0);
    assert.equal(restarted.run("brief").watch?.status, "expired");
  }));

test("relay checks the owner watch on its timer, without a chat, outbox or harness; stop cancels checks", async (t) =>
  withDir("fio-watch-relay-", async (dir) => {
    const { host, edit, channel, clock } = fixture(dir);
    const store = new Store(join(dir, "fio.sqlite"));
    let poll: (() => void) | undefined;
    const interval = globalThis.setInterval;
    t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number) => {
      if (ms === 300000) poll = fn;
      return interval(fn, ms);
    });
    const relay = new Relay({ ...host, store, env: {} });
    try {
      await relay.start();
      await relay.idle();
      edit(0, watch);
      edit(1, follow(1, 4));
      assert.ok(poll);
      poll();
      assert.equal(channel.sent.length, 1);
      assert.equal(relay["chats"].size, 0);
      assert.equal(store.all("SELECT * FROM outbox").length, 0);
    } finally {
      await relay.stop();
      store.close();
    }
    edit(2, follow(2, 4));
    clock.now += 4 * hour;
    poll();
    assert.equal(channel.sent.length, 1);
  }));
