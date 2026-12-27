import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { topicKey } from "../src/files/tool.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import {
  TeamTool,
  type TeamOrigin,
  type TeamPeer,
  type TeamTaskRequest,
} from "../src/team.js";
import { finishTeamTask, teamOwner } from "../src/team-delivery.js";
import { fakeBot, FakeChannel, prompts, withDir } from "./helpers.js";

const signal = new AbortController().signal;
const log = { info() {}, warn() {}, error() {} };

// Keep the real tool, task rows, relay and outbox. Hold the worker's actual
// requests so tests can finish them in any order without starting a model.
async function fixture(dir: string, file = ":memory:", mobile = false) {
  const store = new Store(file);
  const channel = Object.assign(
    new FakeChannel(mobile ? "whatsapp" : "telegram"),
    {
      telegramBotId: mobile ? undefined : "7",
      whatsappScope: mobile ? "scope" : undefined,
      isPrivateOwner: (id: string): boolean => id === "user:one",
    },
  );
  const bot = fakeBot(dir, { name: "lead", teams: ["ops"] });
  if (mobile) {
    const { WHATSAPP_AGENT_DEFAULTS } =
      await import("../src/channels/whatsapp-agent.js");
    bot.channel = {
      ...WHATSAPP_AGENT_DEFAULTS,
      type: "whatsapp_agent",
      allowedUsers: ["user:one"],
    };
  }
  const requests: TeamTaskRequest[] = [];
  const worker = (name: string): TeamPeer => ({
    botConfig: fakeBot(dir, { name, teams: ["ops"], channel: undefined }),
    startTeamTask(request) {
      requests.push(request);
      return true;
    },
    cancelTeamTask() {},
    acceptsTeamOrigin: () => false,
    async flush() {},
  });
  const peers: TeamPeer[] = [worker("worker"), worker("child")];
  const relay = new Relay({ store, channel, bot, teamPeers: () => peers, log });
  peers.push(relay);
  await relay.start();
  await relay.idle();
  function origin(
    chatId = mobile ? "user:one" : "42",
    senders = [chatId],
    threadId?: number,
  ): TeamOrigin {
    const key = topicKey(chatId, threadId);
    const session =
      store.activeSession("lead", key) ??
      store.startSession("lead", key, "native", Date.now());
    return {
      bot: "lead",
      chatId,
      channel: channel.id,
      threadId,
      senders,
      sessionRowId: session.id,
      scope: mobile ? "scope" : "7",
    };
  }
  const tool = new TeamTool(bot, store, () => peers);
  async function delegate(from = origin()) {
    tool.begin(["lead"], from);
    const result = await tool.call(
      "team",
      { bot: "worker", task: "same task" },
      signal,
    );
    assert.equal(result.isError, undefined);
    return requests.at(-1)!;
  }
  function finish(request: TeamTaskRequest, result = `answer ${request.id}`) {
    finishTeamTask(
      store,
      peers,
      request,
      request.path.at(-1)!,
      { result },
      Date.now(),
    );
  }
  function rows() {
    return store.all<{ team_task_id: number; state: string; attempts: number }>(
      "SELECT team_task_id,state,attempts FROM outbox WHERE team_task_id IS NOT NULL ORDER BY id",
    );
  }
  async function close() {
    await relay.stop();
    store.close();
  }
  return {
    relay,
    channel,
    bot,
    store,
    origin,
    tool,
    requests,
    peers,
    delegate,
    finish,
    rows,
    close,
  };
}

test("1–8 delayed and batched returns use IDs, not names, task text or finish order", () =>
  withDir("fio-team-batch-", async (dir) => {
    const h = await fixture(dir);
    try {
      const expected: string[] = [];
      for (let count = 1; count <= 8; count++) {
        const from = h.origin("-9", ["42", "100"], count);
        const start = h.requests.length;
        for (let i = 0; i < count; i++) {
          if (i % 4 === 0) h.tool.begin(["lead"], from);
          await h.tool.call(
            "team",
            { bot: "worker", task: "same task" },
            signal,
          );
          if (i % 4 === 3)
            assert.equal(
              (
                await h.tool.call(
                  "team",
                  { bot: "worker", task: "over limit" },
                  signal,
                )
              ).isError,
              true,
            );
        }
        h.tool.end();
        const batch = h.requests.slice(start).reverse();
        assert.equal(batch.length, count);
        h.channel.offline = true;
        for (const request of batch) {
          h.finish(request);
          h.finish(request, "duplicate");
          expected.push(
            `Teammate worker (task #${request.id}):\n\nanswer ${request.id}`,
          );
        }
        await h.relay.idle();
        h.channel.offline = false;
        await h.relay.flush();
        assert.deepEqual(h.channel.texts(), expected);
        assert.ok(h.channel.sent.every((row) => row.chatId === "-9"));
        assert.equal(h.rows().length, expected.length);
        assert.ok(h.rows().every((row) => row.state === "sent"));
      }
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

test("nested results belong to their exact parent, not the chat or a sibling", () =>
  withDir("fio-team-nested-", async (dir) => {
    const h = await fixture(dir);
    try {
      const parent = await h.delegate();
      const sibling = await h.delegate();
      const worker = new TeamTool(h.peers[0].botConfig, h.store, () => h.peers);
      worker.begin(parent.path, parent.origin, parent.id);
      await worker.call("team", { bot: "child", task: "private" }, signal);
      const child = h.requests.at(-1)!;
      assert.equal(child.parentTaskId, parent.id);
      assert.equal(
        teamOwner(
          h.store,
          h.peers,
          { ...child, parentTaskId: sibling.id },
          "child",
        ),
        undefined,
      );
      h.finish(child, "private child text");
      const status = { task_id: child.id };
      assert.match(
        (await worker.call("team", status, signal)).content[0].text,
        /private child text/,
      );
      worker.begin(sibling.path, sibling.origin, sibling.id);
      assert.equal((await worker.call("team", status, signal)).isError, true);
      assert.equal((await h.tool.call("team", status, signal)).isError, true);
      assert.deepEqual(h.rows(), []);
      h.finish(parent, "parent answer");
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), [
        "Teammate worker (task #1):\n\nparent answer",
      ]);
    } finally {
      await h.close();
    }
  }));

test("wrong task, sender, topic, gateway, missing owner and reset cannot claim a return", () =>
  withDir("fio-team-bind-", async (dir) => {
    const h = await fixture(dir);
    try {
      const from = h.origin("-9", ["42"], 8);
      const first = await h.delegate(from);
      for (const patch of [
        { task: "different" },
        { path: ["lead", "child"] },
        { id: 999 },
        { origin: { ...from, scope: "8" } },
        { origin: { ...from, senders: ["100"] } },
        { origin: { ...from, threadId: 9 } },
        { origin: { ...from, channel: "console" as const } },
      ])
        assert.equal(
          teamOwner(h.store, h.peers, { ...first, ...patch }, "worker"),
          undefined,
        );
      h.tool.begin(["lead"], { ...from, senders: ["100"] });
      assert.equal(
        (
          await h.tool.call(
            "team",
            { action: "cancel", task_id: first.id },
            signal,
          )
        ).isError,
        true,
      );
      assert.doesNotMatch(
        (await h.tool.call("team", {}, signal)).content[0].text,
        /Open tasks/,
      );
      const second = await h.delegate(from);
      h.peers.pop();
      h.finish(first);
      h.peers.push(h.relay);
      h.store.resetChat("lead", topicKey("-9", 8), "/new", Date.now());
      const next = h.origin("-9", ["42"], 8);
      assert.notEqual(next.sessionRowId, from.sessionRowId);
      h.finish(second);
      h.tool.begin(["lead"], next);
      assert.equal(
        (await h.tool.call("team", { task_id: second.id }, signal)).isError,
        true,
      );
      const third = await h.delegate(next);
      h.channel.telegramBotId = undefined;
      h.finish(third);
      assert.deepEqual(h.rows(), []);
      for (const request of h.requests)
        assert.equal(h.store.getTeamTask(request.id)?.state, "failed");
    } finally {
      await h.close();
    }
  }));

test("offline team dispatch rechecks sender grants, bot, session, team and result", () =>
  withDir("fio-team-guard-", async (dir) => {
    const h = await fixture(dir);
    try {
      const config = h.bot.channel;
      assert.ok(config?.type === "telegram");
      const from = h.origin("-9", ["42", "100"], 3);
      for (const revoke of [
        () =>
          config.allowedUserIds.splice(config.allowedUserIds.indexOf(100), 1),
        () => {
          h.channel.telegramBotId = "8";
        },
        () => {
          h.bot.teams = [];
        },
        () =>
          h.store.run(
            "UPDATE team_tasks SET requester_senders='[]' WHERE id=?",
            h.requests.length,
          ),
        () =>
          h.store.run("UPDATE outbox SET thread_id=4 WHERE state='pending'"),
        () =>
          h.store.run(
            "UPDATE outbox SET text='replacement' WHERE state='pending'",
          ),
        () => h.store.resetChat("lead", topicKey("-9", 3), "/new", Date.now()),
      ]) {
        h.channel.offline = true;
        h.finish(await h.delegate(from));
        await h.relay.idle();
        assert.equal(h.rows().at(-1)?.state, "pending");
        revoke();
        h.channel.offline = false;
        await h.relay.flush();
        assert.equal(h.rows().at(-1)?.state, "failed");
        config.allowedUserIds = [42, 100];
        h.bot.teams = ["ops"];
        h.channel.telegramBotId = "7";
      }
      assert.deepEqual(h.channel.sent, []);
    } finally {
      await h.close();
    }
  }));

test("WhatsApp team returns require both the same paired key and current private owner", () =>
  withDir("fio-team-mobile-", async (dir) => {
    const h = await fixture(dir, ":memory:", true);
    try {
      h.finish(await h.delegate());
      await h.relay.idle();
      const stale = await h.delegate();
      h.channel.whatsappScope = "changed";
      h.finish(stale);
      h.channel.whatsappScope = "scope";
      h.channel.offline = true;
      h.finish(await h.delegate());
      await h.relay.idle();
      h.channel.isPrivateOwner = () => false;
      h.channel.offline = false;
      await h.relay.flush();
      assert.deepEqual(
        h.rows().map((row) => row.state),
        ["sent", "failed"],
      );
      assert.deepEqual(h.channel.texts(), [
        "Teammate worker (task #1):\n\nanswer 1",
      ]);
    } finally {
      await h.close();
    }
  }));

test("restart sends only verified pending work; uncertain and interrupted sends are never replayed", () =>
  withDir("fio-team-recovery-", async (dir) => {
    const file = join(dir, "test.sqlite");
    const h = await fixture(dir, file);
    try {
      const original = h.channel.sendText;
      h.channel.sendText = async () => {
        throw new Error("timeout");
      };
      h.finish(await h.delegate());
      await h.relay.idle();
      h.channel.sendText = async () => ({ messageId: "" });
      h.finish(await h.delegate());
      await h.relay.idle();
      h.channel.sendText = original;
      h.channel.offline = true;
      h.finish(await h.delegate());
      h.finish(await h.delegate());
      await h.relay.idle();
      h.store.run("UPDATE outbox SET state='sending' WHERE team_task_id=3");
      await h.delegate();
      assert.deepEqual(
        h.rows().map((row) => row.state),
        ["uncertain", "uncertain", "sending", "pending"],
      );
    } finally {
      await h.close();
    }
    const next = await fixture(dir, file);
    try {
      await next.relay.flush();
      assert.deepEqual(next.channel.texts(), [
        "Teammate worker (task #4):\n\nanswer 4",
      ]);
      assert.deepEqual(
        next.rows().map((row) => row.state),
        ["uncertain", "uncertain", "uncertain", "sent"],
      );
      assert.equal(next.store.getTeamTask(5)?.state, "failed");
      assert.deepEqual(next.requests, []);
      assert.deepEqual(prompts(dir), []);
    } finally {
      await next.close();
    }
  }));

test("legacy migration quarantines unbound team returns without claiming ordinary replies", () =>
  withDir("fio-team-upgrade-", async (dir) => {
    const file = join(dir, "legacy.sqlite");
    const old = new Store(file);
    try {
      old.createTeamTask({
        originBot: "lead",
        requesterBot: "lead",
        chatId: "42",
        channel: "telegram",
        senders: ["42"],
        targetBot: "worker",
        task: "task",
        path: ["lead", "worker"],
        now: Date.now(),
      });
      old.completeTeamTask(1, "done", { result: "old" }, Date.now());
      old.enqueue("lead", "42", "Teammate worker (task #1):\n\nold");
      old.enqueue("lead", "42", "ordinary reply");
      old.db.exec(`DROP INDEX outbox_team_task;
        ALTER TABLE outbox DROP COLUMN team_task_id;
        ALTER TABLE team_tasks DROP COLUMN requester_session;
        ALTER TABLE team_tasks DROP COLUMN requester_scope;`);
    } finally {
      old.close();
    }
    for (let i = 0; i < 2; i++) {
      const store = new Store(file);
      try {
        assert.equal(store.getTeamTask(1)?.requester_scope, null);
        assert.equal(store.getTeamTask(1)?.requester_session, null);
        assert.deepEqual(
          store
            .all<{ state: string }>("SELECT state FROM outbox ORDER BY id")
            .map((row) => row.state),
          ["failed", "pending"],
        );
      } finally {
        store.close();
      }
    }
  }));

test("a conflicting return cannot finish a task; task and outbox updates roll back together", () =>
  withDir("fio-team-atomic-", async (dir) => {
    const h = await fixture(dir);
    try {
      const request = await h.delegate();
      h.finish({ ...request, task: "unrelated" });
      assert.equal(h.store.getTeamTask(request.id)?.state, "open");
      h.store.db
        .exec(`CREATE TEMP TRIGGER reject_delivery BEFORE INSERT ON outbox
        BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
      assert.throws(() => h.finish(request), /synthetic storage failure/);
      assert.equal(h.store.getTeamTask(request.id)?.state, "open");
      assert.deepEqual(h.rows(), []);
      h.store.db.exec("DROP TRIGGER reject_delivery");
      h.finish(request);
      await h.relay.idle();
      assert.throws(
        () =>
          h.store.run(
            `INSERT INTO outbox(bot,chat_id,text,created_at,updated_at,team_task_id)
        VALUES ('lead','42','duplicate',0,0,?)`,
            request.id,
          ),
        /UNIQUE/,
      );
      assert.equal(h.channel.sent.length, 1);
    } finally {
      await h.close();
    }
  }));

for (const command of ["/stop", "/new"])
  test(`${command} withdraws pending follow-ups and cancels open work in only the original topic`, () =>
    withDir("fio-team-reset-", async (dir) => {
      const h = await fixture(dir);
      try {
        h.channel.offline = true;
        const from = h.origin("-9", ["42"], 6);
        const other = h.origin("-9", ["42"], 7);
        h.finish(await h.delegate(from));
        const open = await h.delegate(from);
        const keep = await h.delegate(other);
        await h.relay.idle();
        await h.relay.receive({
          channel: "telegram",
          chatId: "-9",
          senderId: "42",
          threadId: 6,
          messageId: "reset",
          text: command,
        });
        assert.equal(h.store.getTeamTask(open.id)?.state, "cancelled");
        assert.equal(h.store.getTeamTask(keep.id)?.state, "open");
        h.finish(open, "late result");
        h.finish(keep);
        await h.relay.idle();
        h.channel.offline = false;
        await h.relay.flush();
        assert.deepEqual(
          h.rows().map((r) => r.state),
          ["failed", "sent"],
        );
        assert.deepEqual(
          h.channel.texts().filter((t) => t.startsWith("Teammate")),
          ["Teammate worker (task #3):\n\nanswer 3"],
        );
      } finally {
        await h.close();
      }
    }));
