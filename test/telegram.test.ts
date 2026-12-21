import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
  ChannelNotSent,
  ChannelOffline,
  type GatewayReadiness,
  type InboundMessage,
} from "../src/channels/channel.js";
import {
  parseUpdate,
  TelegramChannel,
  TELEGRAM_TEXT_LIMIT,
} from "../src/channels/telegram.js";
import { Store } from "../src/store.js";
import { botDefaults } from "../src/config.js";
import { requireFreshBot } from "../src/bots.js";
import { Relay } from "../src/relay.js";
import { fakeBot, prompts, readAgentLog, T0, withDir } from "./helpers.js";

/** Fake bot token, assembled at runtime. */
const TOKEN = ["123456", "TESTTOKEN"].join(":");
const OWNER = 1001;

interface Call {
  method: string;
  body: Record<string, unknown>;
  url: string;
}

function fakeTelegram(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = url.replace(/^https:\/\/api\.telegram\.org\/bot[^/]+\//, "");
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    else if (init?.body instanceof FormData)
      body = Object.fromEntries(
        [...init.body.entries()].map(([key, value]) => [
          key,
          typeof value === "string" ? value : "<file>",
        ]),
      );
    const call = { method, body, url };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function ok(result: unknown) {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fail(status: number, description: string, retryAfter?: number) {
  return new Response(
    JSON.stringify({
      ok: false,
      error_code: status,
      description,
      ...(retryAfter ? { parameters: { retry_after: retryAfter } } : {}),
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function message(id: number, fields: Record<string, unknown>, from = OWNER) {
  return {
    update_id: 500 + id,
    message: {
      message_id: id,
      date: 1_800_000_000,
      chat: { id: from, type: "private" },
      from: { id: from, is_bot: false, first_name: "Ana" },
      ...fields,
    },
  };
}

test("updates parse into inbound messages; photos and voice become attachments to fetch", () => {
  const text = parseUpdate(message(7, { text: "hi" }), [OWNER]);
  assert.deepEqual(text, {
    kind: "message",
    message: {
      channel: "telegram",
      chatId: String(OWNER),
      senderId: String(OWNER),
      messageId: "7",
      text: "hi",
    },
  });
  const photo = parseUpdate(
    message(8, {
      caption: "look",
      photo: [
        { file_id: "small", width: 90, height: 90, file_size: 1000 },
        { file_id: "big", width: 1280, height: 960, file_size: 90000 },
      ],
    }),
    [OWNER],
  );
  assert.equal(photo.kind, "message");
  if (photo.kind === "message") {
    assert.equal(photo.message.text, "look");
    assert.deepEqual(photo.file, { id: "big", kind: "image", size: 90000 });
  }
  const voice = parseUpdate(
    message(9, {
      voice: { file_id: "v1", mime_type: "audio/ogg", file_size: 2000 },
    }),
    [OWNER],
  );
  assert.equal(voice.kind, "message");
  if (voice.kind === "message")
    assert.deepEqual(voice.file, {
      id: "v1",
      kind: "audio",
      size: 2000,
      mimeType: "audio/ogg",
    });
  const sticker = parseUpdate(message(10, { sticker: { file_id: "s" } }), [
    OWNER,
  ]);
  assert.equal(sticker.kind, "message");
  if (sticker.kind === "message") {
    assert.equal(sticker.message.unsupported, true);
    assert.match(sticker.message.text, /text, photos and voice messages/);
  }
  assert.deepEqual(
    parseUpdate({ update_id: 1, edited_message: { message_id: 1 } }, [OWNER]),
    { kind: "ignored" },
  );
});

test("the allowlist refuses everyone else; an empty list refuses everyone", () => {
  assert.deepEqual(parseUpdate(message(1, { text: "x" }, 2002), [OWNER]), {
    kind: "refused",
    senderId: 2002,
  });
  assert.deepEqual(parseUpdate(message(1, { text: "x" }), []), {
    kind: "refused",
    senderId: OWNER,
  });
});

test("refused senders are bounded and hits refresh their position", async () => {
  const store = new Store(":memory:");
  const logs: string[] = [];
  let updates: unknown[] = [];
  const tg = fakeTelegram(({ method }) =>
    ok(method === "getUpdates" ? updates : true),
  );
  const channel = new TelegramChannel({
    botName: "tg",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    autoPoll: false,
    fetchImpl: tg.fetchImpl,
    log: { info: (line) => logs.push(line), warn() {}, error() {} },
  });
  try {
    await channel.start(async () => assert.fail("refused sender delivered"));
    const refused = channel["refused"];
    const unauthorized = (id: number, senderId: number) =>
      message(id, { text: "hello" }, senderId);
    updates = Array.from({ length: 1000 }, (_, i) =>
      unauthorized(i + 1, 2000 + i),
    );
    await channel.pollOnce();
    assert.equal(refused.size, 1000);
    const logged = logs.length;
    updates = [unauthorized(1001, 2000), unauthorized(1002, 3000)];
    await channel.pollOnce();
    assert.equal(refused.size, 1000);
    assert.equal(logs.length, logged + 1);
    assert.ok(refused.has(2000));
    assert.ok(!refused.has(2001));
    updates = [unauthorized(1003, 2001)];
    await channel.pollOnce();
    assert.match(logs.at(-1)!, /user id 2001\b/);
    assert.equal(refused.size, 1000);
  } finally {
    await channel.stop();
    store.close();
  }
});

test("invalid poll results keep backoff until a valid batch arrives", async () => {
  const store = new Store(":memory:");
  const readiness: GatewayReadiness[] = [];
  let response = () => fail(500, "temporary error");
  const tg = fakeTelegram(({ method }) =>
    method === "getUpdates" ? response() : ok(true),
  );
  const channel = new TelegramChannel({
    botName: "tg",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    autoPoll: false,
    fetchImpl: tg.fetchImpl,
    log: { info() {}, warn() {}, error() {} },
  });
  try {
    await channel.start(
      async () => assert.fail("no updates expected"),
      undefined,
      (state) => readiness.push(state),
    );
    assert.equal(await channel.pollOnce(), 2000);
    response = () => ok({ unexpected: true });
    assert.equal(await channel.pollOnce(), 4000);
    assert.equal(await channel.pollOnce(), 8000);
    assert.equal(readiness.at(-1)?.status, "degraded");
    assert.equal(readiness.at(-1)?.reason, "invalid poll response");

    response = () => ok([]);
    assert.equal(await channel.pollOnce(), 0);
    assert.equal(readiness.at(-1)?.status, "ready");
    response = () => ok(null);
    assert.equal(await channel.pollOnce(), 2000);
    assert.equal(readiness.at(-1)?.reason, "invalid poll response");
  } finally {
    await channel.stop();
    store.close();
  }
});

test("polling persists the offset in SQLite, logs refused senders, and downloads photos", async () => {
  await withDir("fio-tg-poll-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    let round = 0;
    const tg = fakeTelegram((call) => {
      if (call.method.startsWith("getUpdates")) {
        round += 1;
        if (round === 1)
          return ok([
            message(1, { text: "hello" }),
            message(2, { text: "/telemetry" }, 3003),
            message(3, {
              caption: "pic",
              photo: [{ file_id: "p1", width: 10, height: 10, file_size: 4 }],
            }),
          ]);
        return ok([]);
      }
      if (call.method === "getFile")
        return ok({ file_id: "p1", file_path: "photos/p1.jpg", file_size: 4 });
      if (call.url.endsWith("/photos/p1.jpg"))
        return new Response(Buffer.from([1, 2, 3, 4]));
      return ok(true);
    });
    const received: InboundMessage[] = [];
    const logs: string[] = [];
    const make = () =>
      new TelegramChannel({
        botName: "tg",
        token: TOKEN,
        allowedUserIds: [OWNER],
        store,
        fetchImpl: tg.fetchImpl,
        autoPoll: false,
        log: {
          info: (line: string) => logs.push(line),
          warn: (line: string) => logs.push(line),
          error: (line: string) => logs.push(line),
        },
      });
    try {
      const first = make();
      await first.start(async (item) => {
        received.push(item);
      });
      assert.equal(await first.pollOnce(), 0);
      assert.deepEqual(
        received.map((item) => item.text),
        ["hello", "pic"],
      );
      assert.deepEqual(received[1]!.image, {
        data: Buffer.from([1, 2, 3, 4]).toString("base64"),
        mimeType: "image/jpeg",
      });
      assert.ok(
        logs.some((line) =>
          /refused .*user id 3003.*allowed_user_ids/.test(line),
        ),
      );
      assert.ok(!logs.some((line) => line.includes(TOKEN)));
      assert.equal(store.getKv("telegram:offset:tg"), "504");
      await first.stop();
      const second = make();
      await second.start(async () => {});
      await second.pollOnce();
      const polls = tg.calls.filter((call) =>
        call.method.startsWith("getUpdates"),
      );
      assert.equal(polls.at(-1)!.body.offset, 504);
      await second.stop();
    } finally {
      store.close();
    }
  });
});

test("polling checkpoints the accepted prefix and retries a rejected message before later updates", async () => {
  const store = new Store(":memory:");
  const batch = [
    message(1, { text: "accepted" }),
    message(2, { text: "retry" }),
    message(3, { text: "later" }),
  ];
  const tg = fakeTelegram((call) =>
    call.method === "getUpdates"
      ? ok(
          batch.filter(
            (update) => update.update_id >= Number(call.body.offset),
          ),
        )
      : ok(true),
  );
  const channel = new TelegramChannel({
    botName: "retry",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  const attempts: string[] = [];
  try {
    await channel.start(async ({ text }) => {
      attempts.push(text);
      if (text === "retry" && attempts.length === 2)
        throw new Error("admission failed");
    });
    const delay = await channel.pollOnce();
    assert.ok(typeof delay === "number" && delay > 0);
    assert.deepEqual(attempts, ["accepted", "retry"]);
    assert.equal(store.getKv("telegram:offset:retry"), "502");
    assert.equal(await channel.pollOnce(), 0);
    assert.deepEqual(attempts, ["accepted", "retry", "retry", "later"]);
    assert.equal(store.getKv("telegram:offset:retry"), "504");
    assert.equal(await channel.pollOnce(), 0);
    assert.deepEqual(
      tg.calls
        .filter((call) => call.method === "getUpdates")
        .map((call) => call.body.offset),
      [0, 502, 504],
    );
  } finally {
    await channel.stop();
    store.close();
  }
});

test("a rejected album leaves its updates replayable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new Store(":memory:");
  const tg = fakeTelegram((call) => {
    if (call.method === "getUpdates")
      return ok(
        [1, 2].map((id) =>
          message(id, {
            media_group_id: "album",
            photo: [{ file_id: "p" + id, width: 10, height: 10 }],
          }),
        ),
      );
    if (call.method === "getFile") return ok({ file_path: "photo.jpg" });
    return new Response(Buffer.from([1]));
  });
  const channel = new TelegramChannel({
    botName: "album",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  const attempts: Array<string[] | undefined> = [];
  try {
    await channel.start(async (inbound) => {
      attempts.push(inbound.albumMessageIds);
      if (attempts.length === 1) throw new Error("admission failed");
    });
    assert.equal(await channel.pollOnce(), 250);
    t.mock.timers.tick(400);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(attempts, [["1", "2"]]);
    assert.equal(store.getKv("telegram:offset:album"), undefined);

    assert.equal(await channel.pollOnce(), 250);
    t.mock.timers.tick(400);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(attempts, [
      ["1", "2"],
      ["1", "2"],
    ]);
    assert.equal(store.getKv("telegram:offset:album"), "503");
  } finally {
    await channel.stop();
    store.close();
  }
});

test("sendText splits at 4096, replies only with the first part, and maps errors", async () => {
  await withDir("fio-tg-send-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const replies: Array<() => Response> = [];
    let id = 0;
    const tg = fakeTelegram((call) => {
      if (call.method === "sendMessage") {
        const next = replies.shift();
        if (next) return next();
        return ok({ message_id: ++id });
      }
      return ok(true);
    });
    const channel = new TelegramChannel({
      botName: "tg",
      token: TOKEN,
      allowedUserIds: [OWNER],
      store,
      fetchImpl: tg.fetchImpl,
      autoPoll: false,
      log: { info() {}, warn() {}, error() {} },
    });
    try {
      await channel.start(async () => {});
      const text = `${"word ".repeat(1800)}end`;
      const result = await channel.sendText(String(OWNER), text, {
        replyTo: "77",
      });
      assert.equal(result.messageId, "1");
      const sends = tg.calls.filter((call) => call.method === "sendMessage");
      assert.equal(sends.length, 3);
      assert.ok(
        sends.every(
          (call) => String(call.body.text).length <= TELEGRAM_TEXT_LIMIT,
        ),
      );
      assert.equal(sends.map((call) => call.body.text).join(""), text);
      assert.deepEqual(sends[0]!.body.reply_parameters, {
        message_id: 77,
        allow_sending_without_reply: true,
      });
      assert.equal(sends[1]!.body.reply_parameters, undefined);
      assert.equal(sends[0]!.body.parse_mode, undefined, "plain text");

      replies.push(() => fail(400, "Bad Request: chat not found"));
      await assert.rejects(channel.sendText("5", "x"), ChannelNotSent);
      replies.push(() => fail(502, "Bad Gateway"));
      await assert.rejects(
        channel.sendText(String(OWNER), "x"),
        (error: Error) =>
          !(error instanceof ChannelNotSent) &&
          !(error instanceof ChannelOffline) &&
          /outcome unknown/.test(error.message),
      );
      replies.push(() => fail(429, "Too Many Requests", 3));
      await assert.rejects(
        channel.sendText(String(OWNER), "x"),
        ChannelOffline,
      );
      const before = tg.calls.length;
      await assert.rejects(
        channel.sendText(String(OWNER), "y"),
        ChannelOffline,
        "paused for retry_after: nothing is sent",
      );
      assert.equal(tg.calls.length, before);
      await channel.typing(String(OWNER));
      const typing = tg.calls.find((call) => call.method === "sendChatAction");
      assert.deepEqual(typing?.body, {
        chat_id: String(OWNER),
        action: "typing",
      });
    } finally {
      await channel.stop();
      store.close();
    }
  });
});

test("a rejected bot token stops polling without crashing", async () => {
  await withDir("fio-tg-auth-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const polls = [
      ok([]),
      fail(409, "Conflict"),
      ok([]),
      fail(401, "Unauthorized"),
    ];
    const tg = fakeTelegram(({ method }) =>
      method === "getUpdates" ? polls.shift()! : ok([]),
    );
    const states: GatewayReadiness[] = [];
    const logs: string[] = [];
    const channel = new TelegramChannel({
      botName: "tg",
      token: TOKEN,
      allowedUserIds: [OWNER],
      store,
      fetchImpl: tg.fetchImpl,
      autoPoll: false,
      log: {
        info: (line: string) => logs.push(line),
        warn: (line: string) => logs.push(line),
        error: (line: string) => logs.push(line),
      },
    });
    try {
      await channel.start(
        async () => {},
        undefined,
        (state) => states.push(state),
      );
      assert.equal(states.at(-1)?.status, "degraded");
      assert.equal(await channel.pollOnce(), 0);
      assert.equal(await channel.pollOnce(), 30_000);
      assert.equal(states.at(-1)?.reason, "poll conflict (HTTP 409)");
      assert.equal(await channel.pollOnce(), 0);
      assert.equal(await channel.pollOnce(), "stop");
      assert.deepEqual(
        states.map(({ status }) => status),
        ["degraded", "ready", "degraded", "ready", "stopped"],
      );
      assert.equal(states.at(-1)?.reason, "token rejected");
      assert.ok(
        states.every(({ since }) => Number.isFinite(Date.parse(since))),
      );
      assert.match(channel.stoppedReason ?? "", /token was rejected/);
      const calls = tg.calls.length;
      assert.equal(await channel.pollOnce(), "stop");
      assert.equal(tg.calls.length, calls);
      await assert.rejects(
        channel.sendText(String(OWNER), "x"),
        ChannelOffline,
      );
      assert.ok(!logs.some((line) => line.includes(TOKEN)));
    } finally {
      await channel.stop();
      store.close();
    }
  });
});

test("startup replaces the recycled bot's default and private command menu", async () => {
  await withDir("fio-tg-menu-", async (dir) => {
    const store = new Store(join(dir, "test.sqlite"));
    const tg = fakeTelegram(() => ok(true));
    const channel = new TelegramChannel({
      token: TOKEN,
      botName: "menu",
      allowedUserIds: [OWNER],
      store,
      fetchImpl: tg.fetchImpl,
      autoPoll: false,
    });
    try {
      await channel.start(async () => {});
      const updates = tg.calls.filter(
        (c) =>
          c.method === "setMyCommands" &&
          ["default", "all_private_chats"].includes(
            (c.body.scope as { type: string }).type,
          ),
      );
      assert.equal(updates.length, 2);
      for (const update of updates) {
        const names = (update.body.commands as { command: string }[]).map(
          (item) => item.command,
        );
        assert.deepEqual(names, ["menu"]);
      }
      const groupUpdate = tg.calls.find(
        (c) =>
          c.method === "setMyCommands" &&
          (c.body.scope as { type: string }).type === "all_group_chats",
      );
      const groupNames = (
        groupUpdate?.body.commands as { command: string }[]
      ).map((item) => item.command);
      assert.deepEqual(groupNames, ["menu"]);
    } finally {
      await channel.stop();
      store.close();
    }
  });
});

function callback(
  id: number,
  data: string,
  messageId: number,
  sender = OWNER,
  chat = OWNER,
  type = "private",
) {
  return {
    update_id: 500 + id,
    callback_query: {
      id: String(id),
      from: { id: sender, is_bot: false },
      message: {
        message_id: messageId,
        date: 1_800_000_000,
        chat: { id: chat, type },
        from: { id: 123456, is_bot: true },
        text: "never a prompt",
      },
      data,
    },
  };
}

test("polling answers callbacks before dispatch, rejects non-private callbacks and still admits normal messages", async () => {
  const store = new Store(":memory:");
  const tg = fakeTelegram(({ method }) =>
    method === "getUpdates"
      ? ok([
          callback(1, "unknown", 80, 999, 999),
          callback(2, "wrong-chat", 80, OWNER, 2002),
          callback(3, "group", 80, OWNER, OWNER, "group"),
          callback(4, "valid", 80),
          message(5, {
            text: "group message",
            chat: { id: -10, type: "group" },
          }),
        ])
      : ok(true),
  );
  const channel = new TelegramChannel({
    botName: "test",
    token: TOKEN,
    allowedUserIds: [OWNER, 2002],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  const acks = () =>
    tg.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => c.body.callback_query_id);
  const received: unknown[] = [];
  try {
    await channel.start(async (item) => {
      received.push({ item, acks: acks() });
    });
    await channel.pollOnce();
    assert.deepEqual(
      tg.calls.find((c) => c.method === "getUpdates")?.body.allowed_updates,
      ["message", "callback_query", "message_reaction"],
    );
    assert.deepEqual(received, [
      {
        item: {
          channel: "telegram",
          chatId: "1001",
          senderId: "1001",
          messageId: "80",
          text: "",
          callbackData: "valid",
        },
        acks: ["1", "2", "3", "4"],
      },
      {
        item: {
          channel: "telegram",
          chatId: "-10",
          senderId: "1001",
          messageId: "5",
          text: "group message",
        },
        acks: ["1", "2", "3", "4"],
      },
    ]);
    assert.equal(store.getKv("telegram:offset:test"), "506");
  } finally {
    await channel.stop();
    store.close();
  }
});

async function menuChat(
  dir: string,
  mode = "many",
  env: Record<string, string> = {},
) {
  const store = new Store(":memory:");
  const clock = { now: T0 };
  let update: unknown;
  let sent = 0;
  let menuId = 0;
  let inbound = 0;
  const tg = fakeTelegram(({ method, body }) => {
    if (method === "getUpdates") return ok([update]);
    if (method === "sendMessage") {
      sent++;
      if (body.reply_markup) menuId = sent;
      return ok({ message_id: sent });
    }
    return ok(true);
  });
  const channel = new TelegramChannel({
    botName: "test",
    token: TOKEN,
    allowedUserIds: [OWNER, 2002],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  const relay = new Relay({
    bot: fakeBot(dir, {}, { FAKE_OPTIONS: mode, ...env }),
    channel,
    store,
    now: () => clock.now,
  });
  await relay.start();
  async function poll(item: unknown) {
    update = item;
    await channel.pollOnce();
    await relay.idle();
  }
  const last = () =>
    tg.calls.findLast((c) =>
      ["sendMessage", "editMessageText"].includes(c.method),
    )!.body;
  function button(label: RegExp) {
    const markup = last().reply_markup as {
      inline_keyboard: { text: string; callback_data: string }[][];
    };
    assert.ok(markup?.inline_keyboard, JSON.stringify(last()));
    const found = markup.inline_keyboard.flat().find((b) => label.test(b.text));
    assert.ok(found, `missing ${label} in ${JSON.stringify(markup)}`);
    assert.ok(Buffer.byteLength(found.callback_data) <= 64);
    return found.callback_data;
  }
  const click = (data: string, id = menuId, sender = OWNER, chat = sender) =>
    poll(callback(++inbound, data, id, sender, chat));
  return {
    clock,
    relay,
    store,
    button,
    last,
    calls: tg.calls,
    async send(text: string) {
      await poll(message(++inbound, { text }));
    },
    click,
    changes: () =>
      readAgentLog(dir)
        .filter((l) => l.method === "session/set_config_option")
        .map((l) => [l.params.configId, l.params.value]),
    async close() {
      await relay.stop();
      store.close();
    },
  };
}

test("inline model and thinking menus use live ACP labels, current marks and separate pickers", async () => {
  await withDir("fio-inline-", async (dir) => {
    const h = await menuChat(dir);
    try {
      await h.send("/model");
      assert.match(String(h.last().text), /Choose model/);
      assert.equal(
        h.calls.filter(({ method }) => method === "sendMessage").length,
        1,
      );
      assert.ok(
        h.calls.find((c) => c.method === "sendMessage")?.body.reply_markup,
      );
      h.button(/✓ tiny/);
      assert.doesNotMatch(
        JSON.stringify(h.last().reply_markup),
        /← Harness|Close/,
      );
      const deep = h.button(/Deep reasoning.*deep/);
      assert.doesNotMatch(deep, /deep/);
      assert.doesNotMatch(JSON.stringify(h.last()), /autopilot/);
      await h.click(deep);
      assert.match(String(h.last().text), /Model set to deep/);
      assert.deepEqual(h.last().reply_markup, { inline_keyboard: [] });
      await h.send("/thinking");
      h.button(/✓ low/);
      await h.click(h.button(/high/));
      assert.match(String(h.last().text), /Effort set to high/);
      assert.deepEqual(h.store.preferences("test", String(OWNER)), {
        model: "deep",
        effort: "high",
      });
      await h.send("/thinking");
      h.button(/✓ high/);
      await h.click(h.button(/low/));
      await h.send("/thinking@test");
      h.button(/✓ low/);
      await h.send("/thinking high");
      assert.match(String(h.last().text), /Effort set to high/);
      assert.deepEqual(h.changes(), [
        ["engine", "deep"],
        ["reasoning", "high"],
        ["reasoning", "low"],
        ["reasoning", "high"],
      ]);
      assert.deepEqual(prompts(dir), []);
      assert.ok(h.calls.every((c) => !("reply_parameters" in c.body)));
    } finally {
      await h.close();
    }
  });
});

test("inline model and thinking menus survive equivalent Antigravity ACP config updates", async () => {
  await withDir("fio-inline-agy-", async (dir) => {
    const h = await menuChat(dir, "many", {
      FAKE_AGY_MODE: "agy-1.5.30",
    });
    async function refreshConfig() {
      const chat = h.relay["chats"].get(String(OWNER))!;
      const agent = chat.agent!;
      const sessionId = chat.loaded!;
      const before = agent.configs(sessionId);
      await h.send("AGY CONFIG REFRESH");
      const after = agent.configs(sessionId);
      assert.notStrictEqual(after, before);
      assert.deepEqual(after, before);
      h.clock.now += 200;
    }
    try {
      await h.send("/model");
      const deep = h.button(/Deep reasoning/);
      await refreshConfig();
      await h.click(deep);
      assert.match(String(h.last().text), /Model set to deep/);
      await h.send("/thinking");
      const high = h.button(/high/);
      await refreshConfig();
      await h.click(high);
      assert.match(String(h.last().text), /Effort set to high/);
      await h.send("/thinking");
      const low = h.button(/low/);
      await refreshConfig();
      await h.click(low);
      assert.match(String(h.last().text), /Effort set to low/);
      await h.send("/thinking");
      const stale = h.button(/✓ low/);
      await h.send("AGY CONFIG CHANGE");
      await h.click(stale);
      assert.match(String(h.last().text), /Menu expired/);
      assert.deepEqual(h.changes(), [
        ["engine", "deep"],
        ["reasoning", "high"],
        ["reasoning", "low"],
      ]);
    } finally {
      await h.close();
    }
  });
});

test("only the owner's current page works, once, before cancellation or expiry", async () => {
  await withDir("fio-page-", async (dir) => {
    const h = await menuChat(dir);
    try {
      await h.send("/model");
      const deep = h.button(/Deep reasoning/);
      await h.click(deep, 1, 2002);
      await h.click(deep, 1, 999, OWNER);
      await h.click(deep, 99);
      await h.click("/thinking low");
      assert.deepEqual(h.changes(), []);
      await h.click(deep);
      await h.click(deep);
      assert.deepEqual(h.changes(), [["engine", "deep"]]);
      await h.send("/model");
      const old = h.button(/tiny/);
      await h.click(h.button(/Next/));
      h.button(/Previous/);
      const long = h.button(/Model 10/);
      assert.doesNotMatch(long, /provider|long-/);
      await h.click(old);
      await h.click(long);
      assert.deepEqual(h.changes().at(-1), [
        "engine",
        "provider/" + "long-".repeat(16) + "10",
      ]);
      await h.send("/model");
      const cancelled = h.button(/tiny/);
      await h.click(h.button(/Cancel/));
      assert.match(String(h.last().text), /cancel/i);
      await h.click(cancelled);
      await h.send("/model");
      const stale = h.button(/tiny/);
      h.clock.now += 16 * 60_000;
      await h.click(stale);
      assert.match(String(h.last().text), /expired/i);
      assert.equal(h.changes().length, 2);
      assert.deepEqual(prompts(dir), []);
    } finally {
      await h.close();
    }
  });
});

test("old buttons cannot load an agent or change a replacement session", async () => {
  await withDir("fio-stale-", async (dir) => {
    const h = await menuChat(dir);
    try {
      await h.send("/model");
      const first = h.button(/Deep reasoning/);
      await h.relay.closeAgents();
      await h.click(first);
      assert.equal(h.relay.liveAgents(), 0);
      await h.send("/model");
      const second = h.button(/Deep reasoning/);
      await h.send("/new");
      await h.send("ordinary message");
      const before = readAgentLog(dir);
      await h.click(second);
      assert.deepEqual(readAgentLog(dir), before);
      assert.deepEqual(h.changes(), []);
    } finally {
      await h.close();
    }
  });
});

test("unconfirmed ACP selections never produce success or reusable buttons", async () => {
  await withDir("fio-unconfirmed-", async (dir) => {
    const h = await menuChat(dir, "ignore");
    try {
      await h.send("/model");
      const deep = h.button(/deep/);
      await h.click(deep);
      assert.match(String(h.last().text), /not confirmed/i);
      await h.click(deep, 1);
      assert.deepEqual(h.changes(), [["engine", "deep"]]);
      assert.deepEqual(prompts(dir), []);
    } finally {
      await h.close();
    }
  });
});

test("unsupported selectors and multi-word /thinking arguments never reach session/prompt", async () => {
  await withDir("fio-unsupported-", async (dir) => {
    const h = await menuChat(dir, "none");
    try {
      for (const command of [
        "/thinking",
        "/thinking high",
        "/thinking two words",
        "/model",
      ]) {
        await h.send(command);
        assert.match(String(h.last().text), /not advertised/i);
      }
      assert.deepEqual(prompts(dir), []);
      assert.deepEqual(h.changes(), []);
    } finally {
      await h.close();
    }
  });
});

test("cron callbacks require an accessible private menu from this bot", async () => {
  const store = new Store(":memory:");
  const updates = [
    { from: { id: 123456, is_bot: false } },
    { from: { id: 123457, is_bot: true } },
    { from: undefined },
    { date: 0 },
    { date: undefined },
    { message_id: 0 },
    { message_thread_id: 2 },
    { is_topic_message: true },
    {},
  ].map((fields, index) => {
    const update = callback(index + 1, "cron:" + index, 80);
    Object.assign(update.callback_query.message, { date: 1 }, fields);
    return update;
  });
  const tg = fakeTelegram(({ method }) =>
    method === "getUpdates" ? ok(updates) : ok(true),
  );
  const channel = new TelegramChannel({
    botName: "test",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  const received: InboundMessage[] = [];
  try {
    await channel.start(async (item) => {
      received.push(item);
    });
    await channel.pollOnce();
    assert.deepEqual(
      received.map((m) => [m.callbackData, m.telegramCallbackBotId]),
      [["cron:8", "123456"]],
    );
    assert.equal(channel.telegramBotId, "123456");
  } finally {
    await channel.stop();
    store.close();
  }
});

test("private reply metadata preserves prompt identity and distinguishes captions before download", () => {
  const reply_to_message = {
    message_id: 45,
    from: { id: 123457, is_bot: true },
  };
  for (const [fields, expected] of [
    [
      { text: "hi", reply_to_message },
      { messageId: "45", botId: "123457", text: true },
    ],
    [
      { caption: "hi", photo: [{ file_id: "pic" }], reply_to_message },
      { messageId: "45", botId: "123457", text: false },
    ],
    [
      {
        text: "hi",
        reply_to_message: {
          message_id: 45,
          from: { id: 123456, is_bot: false },
        },
      },
      { messageId: "45", text: true },
    ],
  ] as const) {
    const parsed = parseUpdate(message(7, fields), [OWNER]);
    assert.equal(parsed.kind, "message");
    assert.deepEqual(parsed.message.telegramReply, expected);
  }
});

test("spoofed private contexts cannot open crons or answer prompts", () => {
  const reply_to_message = {
    message_id: 45,
    from: { id: 123456, is_bot: true },
  };
  for (const fields of [
    { text: " /CRONS@bot list " },
    { text: "hi", reply_to_message },
  ]) {
    for (const override of [
      { chat: { id: OWNER, type: "group" } },
      { chat: { id: 12, type: "private" } },
      { message_thread_id: 2 },
    ]) {
      assert.equal(
        parseUpdate(message(7, { ...fields, ...override }), [OWNER]).kind,
        "ignored",
      );
    }
  }
  assert.equal(
    parseUpdate(
      message(7, {
        text: "hi",
        reply_to_message: {
          ...reply_to_message,
          chat: { id: 12, type: "private" },
        },
      }),
      [OWNER],
    ).kind,
    "ignored",
  );
});

test("ordinary private topic replies keep working outside /crons", () => {
  const parsed = parseUpdate(
    message(7, {
      text: "/help",
      message_thread_id: 2,
      reply_to_message: {
        message_id: 4,
        message_thread_id: 2,
        from: { id: 123456, is_bot: true },
      },
    }),
    [OWNER],
  );
  assert.equal(parsed.kind, "message");
  assert.equal(parsed.message.text, "/help");
});

test("compaction notice uses exact silent Telegram text and deletes a late send in its own topic", async () => {
  const store = new Store(":memory:");
  const abort = new AbortController();
  const tg = fakeTelegram(({ method }) => {
    if (method === "sendMessage") {
      abort.abort();
      return ok({ message_id: 81 });
    }
    return ok(true);
  });
  const channel = new TelegramChannel({
    botName: "test",
    token: TOKEN,
    allowedUserIds: [OWNER],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
  });
  try {
    await channel.showCompaction("1001", abort.signal, 9);
    assert.deepEqual(
      tg.calls.map(({ method, body }) => ({ method, body })),
      [
        {
          method: "sendMessage",
          body: {
            chat_id: "1001",
            message_thread_id: 9,
            text: "Compacting context…",
            disable_notification: true,
          },
        },
        { method: "deleteMessage", body: { chat_id: "1001", message_id: 81 } },
      ],
    );
  } finally {
    await channel.stop();
    store.close();
  }
});

for (const status of ["completed", "cancelled", "failed", undefined])
  test(`compaction notice is single and dismissed on ${status ?? "turn exit"}`, async () => {
    await withDir("notice-", async (dir) => {
      const { harness } = await import("./helpers.js");
      const h = await harness(
        dir,
        fakeBot(
          dir,
          {},
          {
            FAKE_SCRIPT: JSON.stringify([
              { compact: "in_progress" },
              { compact: "in_progress" },
              ...(status ? [{ compact: status }] : []),
              "answer",
            ]),
          },
        ),
      );
      const seen: AbortSignal[] = [];
      Object.assign(h.channel, {
        async showCompaction(_: string, signal: AbortSignal) {
          seen.push(signal);
          await new Promise<void>((r) =>
            signal.addEventListener("abort", () => r(), { once: true }),
          );
        },
      });
      try {
        await h.channel.push("hello");
        await h.relay.idle();
        assert.equal(seen.length, 1);
        assert(seen[0].aborted);
        assert.deepEqual(h.channel.texts(), ["answer"]);
        await h.channel.push("/new");
        await h.relay.idle();
        assert.equal(seen.length, 1);
      } finally {
        await h.close();
      }
    });
  });

test("polling resets the offset when the Telegram bot ID changes and keeps legacy offsets on upgrade", async () => {
  await withDir("fio-tg-swap-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const logs: string[] = [];
    const offsets: number[] = [];
    const tg = fakeTelegram((call) => {
      if (call.method === "getUpdates") {
        offsets.push(Number(call.body.offset));
        return ok([]);
      }
      return ok(true);
    });
    const make = (token: string) =>
      new TelegramChannel({
        botName: "swap",
        token,
        allowedUserIds: [OWNER],
        store,
        fetchImpl: tg.fetchImpl,
        autoPoll: false,
        log: {
          info: (line: string) => logs.push(line),
          warn: (line: string) => logs.push(line),
          error: (line: string) => logs.push(line),
        },
      });
    try {
      // Legacy upgrade: existing offset with no stored bot ID is preserved.
      store.setKv("telegram:offset:swap", "504");
      const first = make("111:first-token");
      await first.pollOnce();
      assert.equal(offsets.at(-1), 504);
      assert.equal(store.getKv("telegram:offset:swap"), "504");
      assert.equal(store.getKv("telegram:bot-id:swap"), "111");
      await first.stop();

      const rotated = make("111:rotated");
      await rotated.pollOnce();
      assert.equal(offsets.at(-1), 504);
      assert.equal(store.getKv("telegram:offset:swap"), "504");
      await rotated.stop();

      // Switching to a different Telegram bot ID resets offset to 0.
      const second = make("222:second-token");
      await second.pollOnce();
      assert.equal(offsets.at(-1), 0);
      assert.equal(store.getKv("telegram:offset:swap"), "0");
      assert.equal(store.getKv("telegram:bot-id:swap"), "222");
      assert.ok(
        logs.some((line) => /bot ID changed \(111 -> 222\)/.test(line)),
      );
      await second.stop();
    } finally {
      store.close();
    }
  });
});

function swapPoll(
  store: Store,
  respond: (offset: number) => Response,
  token = "222:new",
) {
  const tg = fakeTelegram(({ method, body }) =>
    method === "getUpdates" ? respond(Number(body.offset)) : ok(true),
  );
  return new TelegramChannel({
    botName: "swap",
    token,
    allowedUserIds: [OWNER],
    store,
    fetchImpl: tg.fetchImpl,
    autoPoll: false,
    log: { info() {}, warn() {}, error() {} },
  });
}

test("a confirmed legacy swap polls below the old checkpoint and clears the marker before delivery", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.setKv("telegram:offset:swap", "9000");
  store.setKv("telegram:offset-reset:swap", "222");
  const offsets: number[] = [];
  const channel = swapPoll(store, (offset) => {
    offsets.push(offset);
    return ok([message(1, { text: "new" })]);
  });
  t.after(() => channel.stop());
  const received: string[] = [];
  await channel.start(async (item) => {
    assert.equal(store.getKv("telegram:offset:swap"), "0");
    assert.equal(store.getKv("telegram:bot-id:swap"), "222");
    assert.equal(store.getKv("telegram:offset-reset:swap"), undefined);
    received.push(item.messageId);
  });
  assert.equal(await channel.pollOnce(), 0);
  await channel.pollOnce();
  assert.deepEqual(received, ["1"]);
  assert.deepEqual(offsets, [0, 502]);
  assert.equal(store.getKv("telegram:offset:swap"), "502");
});

test("a failed Telegram identity read or mid-transaction write retries the whole swap", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.setKv("telegram:bot-id:swap", "111");
  store.setKv("telegram:offset:swap", "9000");
  store.setKv("telegram:offset-reset:swap", "222");
  const offsets: number[] = [];
  const channel = swapPoll(store, (offset) => {
    offsets.push(offset);
    return ok([]);
  });
  t.after(() => channel.stop());
  t.mock.method(
    store,
    "getKv",
    () => {
      throw new Error("read busy");
    },
    { times: 1 },
  );
  await assert.rejects(channel.pollOnce(), /read busy/);
  assert.equal(channel["botIdSynced"], false);
  assert.deepEqual(offsets, []);
  const write = store.setKv.bind(store);
  const failure = t.mock.method(
    store,
    "setKv",
    (key: string, value: string) => {
      write(key, value);
      if (key === "telegram:bot-id:swap") throw new Error("write busy");
    },
  );
  await assert.rejects(channel.pollOnce(), /write busy/);
  failure.mock.restore();
  assert.equal(channel["botIdSynced"], false);
  assert.equal(store.getKv("telegram:offset:swap"), "9000");
  assert.equal(store.getKv("telegram:bot-id:swap"), "111");
  assert.equal(store.getKv("telegram:offset-reset:swap"), "222");
  assert.equal(await channel.pollOnce(), 0);
  assert.deepEqual(offsets, [0, 0]);
  assert.equal(channel["botIdSynced"], true);
  assert.equal(store.getKv("telegram:offset:swap"), "0");
  assert.equal(store.getKv("telegram:bot-id:swap"), "222");
  assert.equal(store.getKv("telegram:offset-reset:swap"), undefined);
});

test("an idle or rejected Telegram token leaves a fresh bot reusable and a prior checkpoint intact", async () =>
  withDir("fio-tg-fresh-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const bot = botDefaults("swap", dir);
    const fresh = () => requireFreshBot(bot, dir);
    try {
      for (const status of [401, 404]) {
        const channel = swapPoll(store, () => fail(status, "rejected"));
        assert.equal(await channel.pollOnce(), "stop");
        await channel.stop();
        assert.doesNotThrow(fresh);
      }
      let batch: unknown[] = [];
      const idle = swapPoll(store, () => ok(batch), "111:old");
      await idle.pollOnce();
      assert.equal(store.getKv("telegram:bot-id:swap"), undefined);
      assert.equal(store.getKv("telegram:offset:swap"), undefined);
      assert.doesNotThrow(fresh);
      batch = [message(1, { text: "first" })];
      await idle.pollOnce();
      await idle.stop();
      assert.throws(fresh, /stored history/);
      store.setKv("telegram:offset-reset:swap", "222");
      for (const status of [401, 404]) {
        const channel = swapPoll(store, () => fail(status, "rejected"));
        assert.equal(await channel.pollOnce(), "stop");
        await channel.stop();
        assert.equal(store.getKv("telegram:bot-id:swap"), "111");
        assert.equal(store.getKv("telegram:offset:swap"), "502");
        assert.equal(store.getKv("telegram:offset-reset:swap"), "222");
      }
    } finally {
      store.close();
    }
  }));

test("a pending Telegram reset alone is not history, but an empty successful swap is", async () =>
  withDir("fio-tg-pending-", async (dir) => {
    const store = new Store(join(dir, "fio.sqlite"));
    const fresh = () => requireFreshBot(botDefaults("swap", dir), dir);
    const offsets: number[] = [];
    const channel = swapPoll(store, (offset) => {
      offsets.push(offset);
      return ok([]);
    });
    try {
      store.setKv("telegram:offset-reset:swap", "222");
      assert.doesNotThrow(fresh);
      await channel.pollOnce();
      assert.deepEqual(offsets, [0]);
      assert.equal(store.getKv("telegram:offset-reset:swap"), undefined);
      assert.equal(store.getKv("telegram:bot-id:swap"), "222");
      assert.equal(store.getKv("telegram:offset:swap"), "0");
      assert.throws(fresh, /stored history/);
    } finally {
      await channel.stop();
      store.close();
    }
  }));

test("only the confirmed Telegram identity consumes a pending reset, after a valid poll", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.setKv("telegram:offset:swap", "9000");
  store.setKv("telegram:offset-reset:swap", "222");
  const offsets: number[] = [];
  const previous = swapPoll(
    store,
    (offset) => {
      offsets.push(offset);
      return ok([]);
    },
    "111:old",
  );
  await previous.pollOnce();
  await previous.stop();
  assert.equal(store.getKv("telegram:offset-reset:swap"), "222");
  assert.equal(store.getKv("telegram:offset:swap"), "9000");

  const channel = swapPoll(store, (offset) => {
    offsets.push(offset);
    return ok(offsets.length === 2 ? {} : []);
  });
  t.after(() => channel.stop());
  assert.equal(await channel.pollOnce(), 2000);
  assert.equal(store.getKv("telegram:offset-reset:swap"), "222");
  assert.equal(store.getKv("telegram:bot-id:swap"), "111");
  assert.equal(store.getKv("telegram:offset:swap"), "9000");
  await channel.pollOnce();
  assert.deepEqual(offsets, [9000, 0, 0]);
  assert.equal(store.getKv("telegram:offset-reset:swap"), undefined);
  assert.equal(store.getKv("telegram:bot-id:swap"), "222");
  assert.equal(store.getKv("telegram:offset:swap"), "0");
});

test("private messages and each album part deduplicate by Telegram bot across swaps and rollback", async (t) =>
  withDir("fio-tg-inbound-", async (dir) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = new Store(":memory:");
    t.after(() => store.close());
    const bot = fakeBot(dir);
    const queued: InboundMessage[] = [];
    const downloads: string[] = [];
    let update = 0;
    for (const token of [
      "111:first",
      "222:second",
      "222:rotation",
      "111:rollback",
    ]) {
      // Give repeats fresh update IDs so the offset cannot hide duplicates.
      const batch = [
        message(1, { text: "hello" }),
        ...[2, 3].map((id) =>
          message(id, {
            media_group_id: "group",
            photo: [{ file_id: "photo" + id, width: 10, height: 10 }],
          }),
        ),
      ].map((item) => ({ ...item, update_id: ++update }));
      const tg = fakeTelegram(({ method, body, url }) => {
        if (method === "getUpdates") return ok(batch);
        if (method === "getFile") {
          downloads.push(String(body.file_id));
          return ok({ file_path: "photo.jpg" });
        }
        if (url.endsWith("/photo.jpg")) return new Response(Buffer.from([1]));
        return ok(true);
      });
      const channel = new TelegramChannel({
        botName: bot.name,
        token,
        allowedUserIds: [OWNER],
        store,
        fetchImpl: tg.fetchImpl,
        autoPoll: false,
      });
      const relay = new Relay({ bot, store, channel });
      // Stop at the admission boundary, before starting an ACP agent.
      relay["queueMessage"] = (_, item) => {
        queued.push(item);
      };
      try {
        await channel.start((item) => relay.receive(item));
        await channel.pollOnce();
        t.mock.timers.tick(400);
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        await relay.stop();
      }
    }
    assert.deepEqual(
      queued.map((m) => [m.telegramBotId, m.messageId, m.albumMessageIds]),
      [
        ["111", "1", undefined],
        ["111", "2", ["2", "3"]],
        ["222", "1", undefined],
        ["222", "2", ["2", "3"]],
      ],
    );
    assert.deepEqual(downloads, ["photo2", "photo3", "photo2", "photo3"]);
    assert.equal(store.all("SELECT 1 FROM inbound").length, 6);
  }));
