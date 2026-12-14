import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import {
  fakeBot,
  harness,
  prompts,
  readAgentLog,
  T0,
  withDir,
  type Harness,
} from "./helpers.js";

function telegram(dir: string) {
  return fakeBot(dir, {
    channel: {
      type: "telegram",
      allowedUserIds: [42, 43],
      tokenEnv: "BOT_TOKEN",
    },
  });
}
const minute = 60000;
async function command(h: Harness, text: string, chatId = "42") {
  await h.channel.push(text, chatId);
  await h.relay.idle();
  return h.channel.texts().at(-1)!;
}

test("upgrading an existing outbox preserves its rows and is repeatable", async () => {
  await withDir("fio-upgrade-", async (dir) => {
    const file = join(dir, "fio.sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE outbox (
      id INTEGER PRIMARY KEY, bot TEXT, chat_id TEXT, text TEXT, reply_to TEXT, state TEXT,
      attempts INTEGER, created_at INTEGER, updated_at INTEGER, result TEXT
    );
    INSERT INTO outbox VALUES (7,'test','42','old reply','25','pending',2,1,1,NULL);`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const store = new Store(file);
      try {
        const row = store.get(
          "SELECT * FROM outbox WHERE id=7 AND text='old reply' AND reply_to='25' AND state='pending' AND attempts=2 AND schedule_id IS NULL",
        );
        assert.ok(row);
      } finally {
        store.close();
      }
    }
  });
});

test("/crons stays local, isolates chats and bots, validates and cancels", async () => {
  await withDir("fio-crons-", async (dir) => {
    const bot = telegram(dir);
    const h = await harness(dir, bot);
    try {
      assert.match(await command(h, "/crons@test"), /No schedules/);
      assert.match(await command(h, "/crons once 10 oi"), /#1.*20:25/);
      assert.match(await command(h, "/crons"), /#1.*oi/);
      assert.doesNotMatch(await command(h, "/crons", "43"), /oi/);
      assert.match(await command(h, "/crons cancel 1", "43"), /not found/i);
      const other = await harness(
        dir,
        { ...bot, name: "other" },
        { store: h.store },
      );
      try {
        assert.match(await command(other, "/crons cancel 1"), /not found/i);
        assert.match(await command(other, "/crons"), /No schedules/);
      } finally {
        await other.close();
      }
      for (const args of [
        "once 0 oi",
        "once 1.5 oi",
        "once 1",
        "once 1 " + "x".repeat(1001),
        "cron UTC * * * * * * | hi",
        "cron UTC H * * * * | hi",
        "cron UTC 60 * * * * | hi",
        "cron +01:00 * * * * * | hi",
        "cron Invalid/Zone 0 9 * * MON | hi",
        "cron UTC @hourly | hi",
        "cancel 0",
        "oops",
      ]) {
        assert.doesNotMatch(
          await command(h, "/crons " + args),
          /Scheduled #|Cancelled #/,
        );
      }
      assert.match(await command(h, "/crons cancel 1"), /Cancelled #1/);
      await h.channel.push("/crons once 10 unauthorized", "777");
      await h.relay.receive({
        channel: "telegram",
        chatId: "-10",
        senderId: "42",
        messageId: "group",
        text: "/crons once 10 group",
      });
      assert.equal(h.store.all("SELECT * FROM schedules").length, 0);
      assert.deepEqual(readAgentLog(dir), []);
      for (let i = 0; i < 20; i++) await command(h, "/crons once 1 test");
      assert.match(await command(h, "/crons once 1 overflow"), /limit of 20/i);
      assert.match(await command(h, "/crons once 1 works", "43"), /Scheduled/);
      h.clock.now += 10 * minute;
      await h.relay.tick();
      assert.equal(h.channel.texts().includes("oi"), false);
    } finally {
      await h.close();
    }
  });
});

test("one-off admission rolls back as a unit and leaves just one durable delivery across restarts", async () => {
  await withDir("fio-once-", async (dir) => {
    const bot = telegram(dir),
      clock = { now: T0 };
    let h = await harness(dir, bot, { clock });
    try {
      await command(h, "/crons once 10 oi");
      clock.now += 10 * minute - 1;
      await h.relay.tick();
      assert.equal(h.channel.texts().includes("oi"), false);
      clock.now++;
      h.store.db.exec(
        "CREATE TRIGGER broken BEFORE DELETE ON schedules BEGIN SELECT RAISE(ABORT,'rollback'); END",
      );
      assert.throws(() => h.relay.tick(), /rollback/);
      assert.equal(
        h.store.all("SELECT * FROM outbox WHERE text='oi'").length,
        0,
      );
      assert.equal(h.store.all("SELECT * FROM schedules").length, 1);
    } finally {
      await h.close();
    }
    h = await harness(dir, bot, { clock: { now: T0 } });
    try {
      h.store.db.exec("DROP TRIGGER broken");
      h.channel.offline = true;
      h.clock.now = clock.now;
      await Promise.all(Array.from({ length: 10 }, () => h.relay.tick()));
      assert.equal(h.store.all("SELECT * FROM schedules").length, 0);
      assert.equal(
        h.store.all("SELECT * FROM outbox WHERE text='oi' AND state='pending'")
          .length,
        1,
      );
    } finally {
      await h.close();
    }
    h = await harness(dir, bot, { clock });
    try {
      await h.relay.idle();
      await h.relay.tick();
      assert.deepEqual(h.channel.sent, [
        { text: "oi", chatId: "42", replyTo: undefined },
      ]);
      assert.deepEqual(prompts(dir), []);
    } finally {
      await h.close();
    }
  });
});

test("cron observes DST, skips downtime backlog and coalesces offline occurrences", async () => {
  await withDir("fio-cron-", async (dir) => {
    const clock = { now: Date.parse("2026-03-07T12:00Z") };
    const bot = telegram(dir);
    let h = await harness(dir, bot, { clock });
    try {
      assert.match(
        await command(h, "/crons cron America/New_York 0 9 * * * | morning"),
        /14:00/,
      );
      assert.match(
        await command(h, "/crons cron UTC 0 9 * * THU | quinta"),
        /2026-03-12/,
      );
      clock.now += 120 * minute;
      await h.relay.tick();
      assert.match(await command(h, "/crons"), /2026-03-08T13:00/);
      assert.deepEqual(
        h.channel.texts().filter((t) => t === "morning"),
        ["morning"],
      );
    } finally {
      await h.close();
    }
    clock.now = Date.parse("2026-04-04T15:00Z");
    h = await harness(dir, bot, { clock });
    try {
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), ["morning", "quinta"]);
      h.channel.offline = true;
      for (let i = 0; i < 4; i++) {
        clock.now += 1440 * minute;
        await h.relay.tick();
      }
      h.channel.offline = false;
      await h.relay.flush();
      assert.deepEqual(h.channel.texts(), ["morning", "quinta", "morning"]);
    } finally {
      await h.close();
    }
  });
});

test("revoked private destinations cannot receive queued or due reminders on restart", async () => {
  await withDir("fio-revoke-", async (dir) => {
    const bot = telegram(dir),
      clock = { now: T0 };
    let h = await harness(dir, bot, { clock });
    try {
      await command(h, "/crons once 1 queued");
      await command(h, "/crons once 2 due");
      h.channel.offline = true;
      clock.now += minute;
      await h.relay.tick();
    } finally {
      await h.close();
    }
    clock.now += minute;
    h = await harness(
      dir,
      {
        ...bot,
        channel: {
          type: "telegram",
          allowedUserIds: [43],
          tokenEnv: "BOT_TOKEN",
        },
      },
      { clock },
    );
    try {
      await h.relay.idle();
      assert.deepEqual(h.channel.sent, []);
      assert.equal(
        h.store.all("SELECT * FROM outbox WHERE state='pending'").length,
        0,
      );
    } finally {
      await h.close();
    }
  });
});

test("Portuguese prompt gets a live scoped stdio MCP. Only literal oi goes through the outbox ten minutes later", async () => {
  await withDir("fio-tools-", async (dir) => {
    const bot = telegram(dir);
    bot.agent.env.FAKE_WAIT_PERMISSION = "1";
    const h = await harness(dir, bot, {
      env: { BOT_TOKEN: "other-secret", OTHER_KEY: "private-key" },
    });
    const client = new Client({ name: "fake-model", version: "1" });
    try {
      await command(h, "/crons once 20 private", "43");
      const prompt = "Programe um cron pra mandar um oi daqui a 10 minutos";
      await h.channel.push(prompt);
      await h.channel.waitFor(/Reply with the number/);
      const servers = readAgentLog(dir).find((l) => l.method === "session/new")!
        .params.mcpServers as McpServerStdio[];
      const server = servers.find((s) => s.name === "fio-schedule");
      assert.ok(server);
      assert.deepEqual(server.env, []);
      assert.deepEqual(
        [server.command, server.args[0]],
        ["/usr/bin/env", "-i"],
      );
      assert.doesNotMatch(
        JSON.stringify(server),
        /other-secret|private-key|BOT_TOKEN/,
      );
      await client.connect(
        new StdioClientTransport({
          command: server.command,
          args: server.args,
          stderr: "pipe",
        }),
      );
      const { tools } = await client.listTools();
      assert.match(
        tools.find((t) => t.name === "schedule_agent_create")?.description ??
          "",
        /automatically.*nothing to report.*exactly NOTHING.*no message/i,
      );
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        "schedule_agent_create",
        "schedule_cancel",
        "schedule_create",
        "schedule_list",
      ]);
      const call = (name: string, args = {}) =>
        client.callTool({ name: "schedule_" + name, arguments: args });
      assert.doesNotMatch(JSON.stringify(await call("list")), /private/);
      assert.ok((await call("cancel", { id: 1 })).isError);
      const request = { afterMinutes: 10, text: "oi" };
      for (const extra of [
        { chatId: "43" },
        { bot: "other" },
        { command: "run" },
        { prompt: "run" },
        { cron: "* * * * *" },
        { afterMinutes: 0 },
      ])
        assert.ok((await call("create", { ...request, ...extra })).isError);
      const start = Date.now();
      assert.match(
        JSON.stringify(await call("create", request)),
        /Scheduled #2/,
      );
      const due = h.store.get<{ next_run: number }>(
        "SELECT next_run FROM schedules WHERE id=2",
      )!.next_run;
      assert.ok(due >= start + 10 * minute && due <= Date.now() + 10 * minute);
      assert.match(JSON.stringify(await call("list")), /oi/);
      assert.match(
        JSON.stringify(
          await call("create", {
            cron: "0 9 * * MON",
            timezone: "UTC",
            text: "weekly",
          }),
        ),
        /Scheduled #3/,
      );
      assert.match(
        JSON.stringify(await call("cancel", { id: 3 })),
        /Cancelled #3/,
      );
      await h.channel.push("1");
      await h.relay.idle();
      assert.ok((await call("create", request)).isError);
      h.clock.now = due - 1;
      await h.relay.tick();
      assert.ok(!h.channel.texts().includes("oi"));
      h.clock.now++;
      await h.relay.tick();
      assert.deepEqual(
        h.channel.sent.filter((s) => s.text === "oi"),
        [{ text: "oi", chatId: "42", replyTo: undefined }],
      );
      assert.equal(prompts(dir).length, 1);
      assert.match(prompts(dir)[0].params.prompt![0].text!, /Programe um cron/);
      await h.relay.closeAgents();
      h.channel.sent.length = 0;
      await h.channel.push("new turn");
      await h.channel.waitFor(/Reply with the number/);
      const loaded = readAgentLog(dir).find((l) => l.method === "session/load")!
        .params.mcpServers as McpServerStdio[];
      assert.ok(loaded.some((s) => s.name === "fio-schedule"));
      assert.ok(
        (await call("list")).isError,
        "an old MCP cannot access the loaded session",
      );
      await h.channel.push("/stop");
      await h.relay.idle();
      assert.equal(h.store.all("SELECT * FROM schedule_grants").length, 0);
    } finally {
      await client.close();
      await h.close();
    }
  });
});
