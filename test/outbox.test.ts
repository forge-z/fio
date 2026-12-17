import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flushOutbox, HELP_TEXT } from "../src/relay.js";
import { Store } from "../src/store.js";
import { FakeChannel, fakeBot, harness, withDir } from "./helpers.js";

const quiet = { info() {}, warn() {}, error() {} };

test("outbox rows survive an offline channel and a restart, then deliver in order", async () => {
  await withDir("fio-outbox-", async (dir) => {
    const file = join(dir, "fio.sqlite");
    let store = new Store(file);
    const channel = new FakeChannel();
    channel.offline = true;
    const first = store.enqueue("b", "42", "one", "m1");
    store.enqueue("b", "42", "two");
    await flushOutbox(store, "b", channel, quiet, (id) => id === "42");
    const states = () =>
      store
        .all<{ state: string }>("SELECT state FROM outbox ORDER BY id")
        .map((row) => row.state);
    assert.deepEqual(states(), ["pending", "pending"]);
    assert.equal(channel.sent.length, 0);
    // A crash while a row was being sent leaves it 'sending'.
    store.run("UPDATE outbox SET state='sending' WHERE id=?", first);
    store.close();

    store = new Store(file);
    assert.deepEqual(
      states(),
      ["uncertain", "pending"],
      "a row caught mid-send is not resent after a restart",
    );
    store.run("UPDATE outbox SET state='pending' WHERE id=?", first);
    channel.offline = false;
    await flushOutbox(store, "b", channel, quiet, (id) => id === "42");
    assert.deepEqual(states(), ["sent", "sent"]);
    assert.deepEqual(channel.sent, [
      { chatId: "42", text: "one", replyTo: "m1" },
      { chatId: "42", text: "two", replyTo: undefined },
    ]);
    store.close();
  });
});

test("clearing the Telegram allowlist blocks pending private replies on restart", async () => {
  await withDir("fio-revoked-", async (dir) => {
    const bot = fakeBot(dir, {
      channel: { type: "telegram", tokenEnv: "BOT_TOKEN", allowedUserIds: [] },
    });
    const store = new Store(join(dir, "fio.sqlite"));
    store.enqueue(bot.name, "42", "private reply", "m1");
    store.close();

    const h = await harness(dir, bot);
    try {
      await h.relay.idle();
      assert.deepEqual(h.channel.sent, []);
      assert.equal(
        h.store.get<{ state: string }>("SELECT state FROM outbox")?.state,
        "failed",
      );
    } finally {
      await h.close();
    }
  });
});

test("a reply produced while the channel is offline is delivered once it is back", async () => {
  await withDir("fio-outbox-relay-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      h.channel.offline = true;
      await h.channel.push("hello");
      await h.relay.idle();
      assert.equal(h.channel.sent.length, 0);
      assert.equal(
        h.store.get<{ n: number }>(
          "SELECT count(*) AS n FROM outbox WHERE state='pending'",
        )?.n,
        1,
      );
      h.channel.offline = false;
      await h.relay.flush();
      assert.deepEqual(h.channel.texts(), ["reply 1 to: hello"]);
    } finally {
      await h.close();
    }
  });
});

for (const allowedUserIds of [[], [43], [42]]) {
  test(`queued Telegram group replies recheck their sender after restart with [${allowedUserIds}]`, async () => {
    await withDir("fio-group-", async (dir) => {
      const bot = (ids: number[]) =>
        fakeBot(dir, {
          channel: {
            type: "telegram",
            tokenEnv: "BOT_TOKEN",
            allowedUserIds: ids,
          },
        });
      const first = await harness(dir, bot([42, 43]));
      const chatId = "-100123";
      try {
        first.channel.offline = true;
        await first.relay.receive({
          channel: "telegram",
          chatId,
          senderId: "42",
          messageId: "1",
          text: "/help",
        });
        await first.relay.idle();
        first.store.enqueue(bot([]).name, chatId, "legacy");
      } finally {
        await first.close();
      }
      const second = await harness(dir, bot(allowedUserIds));
      try {
        await second.relay.idle();
        const allowed = allowedUserIds.includes(42);
        assert.deepEqual(second.channel.texts(), allowed ? [HELP_TEXT] : []);
        assert.deepEqual(
          second.store
            .all<{ state: string }>("SELECT state FROM outbox ORDER BY id")
            .map((row) => row.state),
          [allowed ? "sent" : "failed", "failed"],
        );
      } finally {
        await second.close();
      }
    });
  });
}

test("Telegram group deliveries without an authorization check fail closed", async () => {
  const store = new Store(":memory:");
  try {
    store.enqueue("b", "-100123", "legacy");
    const channel = new FakeChannel();
    await flushOutbox(store, "b", channel, quiet);
    assert.deepEqual(channel.sent, []);
    assert.equal(
      store.get<{ state: string }>("SELECT state FROM outbox")?.state,
      "failed",
    );
  } finally {
    store.close();
  }
});

test("revoking one sender blocks a batched group turn but preserves another sender's command", async () => {
  await withDir("fio-batch-", async (dir) => {
    const bot = fakeBot(dir, {
      channel: {
        type: "telegram",
        tokenEnv: "BOT_TOKEN",
        allowedUserIds: [42, 43],
      },
    });
    const first = await harness(dir, bot);
    try {
      first.channel.offline = true;
      const receive = (senderId: string, messageId: string, text: string) =>
        first.relay.receive({
          channel: "telegram",
          chatId: "-100123",
          senderId,
          messageId,
          text,
        });
      await Promise.all([receive("42", "1", "one"), receive("43", "2", "two")]);
      await receive("43", "3", "/help");
      await first.relay.idle();
      assert.equal(
        first.store.all("SELECT * FROM outbox WHERE state='pending'").length,
        2,
      );
    } finally {
      await first.close();
    }
    assert.equal(bot.channel?.type, "telegram");
    bot.channel.allowedUserIds = [43];
    const second = await harness(dir, bot);
    try {
      await second.relay.idle();
      assert.deepEqual(second.channel.texts(), [HELP_TEXT]);
      assert.equal(
        second.store.all("SELECT * FROM outbox WHERE state='failed'").length,
        1,
      );
    } finally {
      await second.close();
    }
  });
});

test("malformed Telegram group destinations fail even with an allowed sender", async () => {
  const store = new Store(":memory:");
  try {
    store.enqueue("b", "-invalid", "reply", undefined, Date.now(), undefined, [
      "42",
    ]);
    const channel = new FakeChannel();
    await flushOutbox(store, "b", channel, quiet, (id) => id === "42");
    assert.deepEqual(channel.sent, []);
    assert.equal(
      store.get<{ state: string }>("SELECT state FROM outbox")?.state,
      "failed",
    );
  } finally {
    store.close();
  }
});

test("private Telegram replies require an authorization check", async () => {
  const store = new Store(":memory:");
  try {
    store.enqueue("b", "42", "private");
    const channel = new FakeChannel();
    await flushOutbox(store, "b", channel, quiet);
    assert.deepEqual(channel.sent, []);
    assert.ok(store.get("SELECT 1 FROM outbox WHERE state='failed'"));
  } finally {
    store.close();
  }
});

for (const active of ["console", "whatsapp", "telegram"] as const) {
  test(`after restart ${active} claims only its own pending deliveries`, async () => {
    await withDir("fio-routing-", async (dir) => {
      const file = join(dir, "fio.sqlite");
      const old = new DatabaseSync(file);
      old.exec(`CREATE TABLE outbox (
        id INTEGER PRIMARY KEY, bot TEXT, chat_id TEXT, text TEXT, reply_to TEXT,
        state TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
        created_at INTEGER, updated_at INTEGER, result TEXT
      );
      INSERT INTO outbox(bot,chat_id,text) VALUES
        ('b','42','private'), ('b','console','local'), ('b','user:abc','mobile');`);
      old.close();
      const first = new Store(file);
      first.touchChat("b", "-10", "telegram", 1);
      first.enqueue("b", "-10", "group", undefined, 1, undefined, ["42"]);
      first.enqueue("b", "42", "reminder", undefined, 1, 7);
      first.enqueue("b", "42", "confirmation", undefined, 1, 0);
      first.close();

      const store = new Store(file);
      try {
        const channel = new FakeChannel(active);
        const expected = {
          console: ["local"],
          whatsapp: ["mobile"],
          telegram: ["private", "group", "reminder", "confirmation"],
        }[active];
        const rows = store.all<{ text: string }>(
          "SELECT * FROM outbox ORDER BY id",
        );
        await flushOutbox(store, "b", channel, quiet, (id) => id === "42");
        assert.deepEqual(channel.texts(), expected);
        assert.deepEqual(
          store.all("SELECT * FROM outbox WHERE state='pending' ORDER BY id"),
          rows.filter((row) => !expected.includes(row.text)),
        );
      } finally {
        store.close();
      }
    });
  });
}

test("new replies keep their source channel even if a chat ID was reused", async () => {
  await withDir("fio-reuse-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    store.touchChat("test", "42", "telegram", 1);
    store.enqueue("test", "42", "old reply");
    const local = await harness(
      dir,
      fakeBot(dir, { channel: { type: "console" } }),
      { store },
    );
    try {
      await local.channel.push("/help", "42");
      await local.relay.idle();
      assert.deepEqual(local.channel.texts(), [HELP_TEXT]);
    } finally {
      await local.close();
      store.close();
    }
    const remote = await harness(dir, fakeBot(dir));
    try {
      await remote.relay.idle();
      assert.deepEqual(remote.channel.texts(), ["old reply"]);
    } finally {
      await remote.close();
    }
  });
});
