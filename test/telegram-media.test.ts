import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { InboundMessage } from "../src/channels/channel.js";
import { TelegramChannel, parseUpdate } from "../src/channels/telegram.js";
import { Store } from "../src/store.js";

const chat = { type: "supergroup", id: -10 };
const doc = { file_id: "d", file_name: "a.zip", mime_type: "application/zip" };
function update(id: number, fields: Record<string, unknown>) {
  return {
    update_id: id,
    message: {
      message_id: id,
      chat,
      from: { id: 5 },
      message_thread_id: 2,
      ...fields,
    },
  };
}
function ok(result: unknown) {
  return Response.json({ ok: true, result });
}

test("invalid origins are ignored before downloading", () => {
  for (const fields of [
    { chat: { id: 8, type: "private" } },
    { chat: { id: 0, type: "group" } },
    { message_thread_id: 0 },
    { message_thread_id: "2" },
    { message_id: -1 },
  ]) {
    assert.equal(
      parseUpdate(update(1, { document: doc, ...fields }), [5]).kind,
      "ignored",
    );
  }
});

test("scoped albums span polls and isolate topics, senders and chats. Voice is transcribed without embedding bytes", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "tg-media-"));
  const store = new Store(":memory:");
  const album = { document: doc, media_group_id: "album" };
  const batches = [
    [update(1, { ...album, caption: "first" })],
    [
      update(2, { ...album, caption: "second" }),
      update(3, { ...album, message_thread_id: 4 }),
      update(4, { ...album, from: { id: 7 } }),
      update(5, { ...album, chat: { ...chat, id: -11 } }),
    ],
    [
      update(6, { voice: { file_id: "v" } }),
      update(7, { document: { ...doc, file_size: 11 * 1024 * 1024 } }),
      update(8, { document: doc, from: { id: 9 } }),
      update(9, { document: { ...doc, file_id: "big" } }),
    ],
  ];
  let downloads = 0;
  const received: InboundMessage[] = [];
  const channel = new TelegramChannel({
    workspace,
    store,
    botName: "bot",
    token: "dummy",
    allowedUserIds: [5, 7],
    autoPoll: false,
    transcribe: async (bytes, mime) => mime + " " + bytes.length,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/getUpdates")) return ok(batches.shift());
      if (String(url).endsWith("/getFile"))
        return ok({
          file_path: "files/d",
          file_size:
            JSON.parse(String(init?.body)).file_id === "big"
              ? 11 * 1024 * 1024
              : 3,
        });
      if (String(url).endsWith("/files/d")) {
        downloads++;
        return new Response("abc");
      }
      return ok(true);
    },
  });
  t.after(async () => {
    await channel.stop();
    store.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  await channel.start(async (message) => {
    received.push(message);
  });
  await channel.pollOnce();
  assert.equal(received.length, 0);
  await channel.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.equal(received.length, 4);
  const first = received.find((message) => message.messageId === "1")!;
  assert.equal(first.threadId, 2);
  assert.equal(first.mediaGroupId, "album");
  assert.equal(first.text, "first\nsecond");
  assert.equal(first.attachments?.length, 2);
  assert.notEqual(first.attachments![0]!.path, first.attachments![1]!.path);
  for (const item of first.attachments!) {
    assert.equal(item.mimeType, "application/zip");
    assert.equal(item.size, 3);
    assert.equal(readFileSync(item.path, "utf8"), "abc");
  }
  await channel.pollOnce();
  assert.equal(downloads, 6);
  assert.match(received[4]!.text, /audio\/ogg 3/);
  assert.equal(received[4]!.audio, undefined);
  assert.ok(received[4]!.attachments?.length);
  for (const failure of received.slice(5))
    assert.match(failure.text, /could not be downloaded/);
});

test("media needs positive acknowledgment and routes multipart to the topic without leaking the token", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const forms: FormData[] = [];
  const replies = [
    ok({ message_id: 4, chat, message_thread_id: 2 }),
    ok({ message_id: 0, chat, message_thread_id: 2 }),
    ok({}),
    Response.json({ ok: false, description: "dummy" }, { status: 400 }),
  ];
  const channel = new TelegramChannel({
    store,
    botName: "bot",
    token: "dummy",
    allowedUserIds: [5],
    fetchImpl: async (_url, init) => {
      forms.push(init!.body as FormData);
      return replies.shift()!;
    },
  });
  const send = () =>
    channel.sendMedia(
      "-10",
      { kind: "document", filename: "a.zip", data: "YWJj" },
      { threadId: 2 },
    );
  assert.deepEqual(await send(), { messageId: "4" });
  assert.equal(forms[0]!.get("message_thread_id"), "2");
  assert.equal(await (forms[0]!.get("document") as File).text(), "abc");
  await assert.rejects(send);
  await assert.rejects(send);
  await assert.rejects(send, (error) => !String(error).includes("dummy"));
});

test("album offset waits for dispatch and stop leaves pending parts for replay", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "tg-album-"));
  const store = new Store(":memory:");
  t.after(() => {
    store.close();
    rmSync(workspace, { force: true, recursive: true });
  });
  const offsets: number[] = [];
  const channel = new TelegramChannel({
    workspace,
    store,
    botName: "bot",
    token: "dummy",
    allowedUserIds: [5],
    autoPoll: false,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/getUpdates")) {
        offsets.push(JSON.parse(String(init?.body)).offset);
        return ok([
          update(offsets.length, { document: doc, media_group_id: "1" }),
        ]);
      }
      if (String(url).endsWith("/getFile")) return ok({ file_path: "a.zip" });
      if (String(url).endsWith("/a.zip")) return new Response("abc");
      return ok(true);
    },
  });
  const messages: InboundMessage[] = [];
  await channel.start(async (message) => {
    messages.push(message);
  });
  await channel.pollOnce();
  await channel.pollOnce();
  assert.deepEqual(offsets, [0, 0]);
  assert.ok(Number(store.getKv("telegram:offset:bot") ?? 0) <= 1);
  await channel.stop();
  assert.equal(messages.length, 0);
  assert.ok(Number(store.getKv("telegram:offset:bot") ?? 0) <= 1);
});

test("photo and audio uploads check the acknowledgment destination and reject malformed success", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const replies = [
    ok({ message_id: 4, chat: { id: -10 }, message_thread_id: 2 }),
    ok({ message_id: 5, chat: { id: -10 }, message_thread_id: 2 }),
    ok({ message_id: 6, chat: { id: -20 }, message_thread_id: 2 }),
    ok({ message_id: 7, chat, message_thread_id: 4 }),
    ok({ message_id: 8, message_thread_id: 2 }),
    ok({ message_id: 9, chat }),
    new Response("broken"),
  ];
  const calls: { method: string; body: FormData }[] = [];
  const channel = new TelegramChannel({
    store,
    botName: "bot",
    token: "dummy",
    allowedUserIds: [5],
    fetchImpl: async (url, init) => {
      calls.push({
        method: String(url).split("/").at(-1)!,
        body: init!.body as FormData,
      });
      return replies.shift()!;
    },
  });
  const send = (kind: "photo" | "audio") =>
    channel.sendMedia(
      "-10",
      { kind, data: "YWJj", filename: "test", caption: "hello" },
      { threadId: 2 },
    );
  for (const [kind, method] of [
    ["photo", "sendPhoto"],
    ["audio", "sendAudio"],
  ] as const) {
    await send(kind);
    const call = calls.at(-1)!;
    assert.equal(call.method, method);
    assert.equal(call.body.get("caption"), "hello");
    assert.equal(await (call.body.get(kind) as File).text(), "abc");
  }
  for (let i = 0; i < 5; i++) await assert.rejects(send("photo"), /unknown/);
});

test("the relay can supply a workspace on start, including when transcription fails", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "telegram-workspace-"));
  const store = new Store(":memory:");
  const channel = new TelegramChannel({
    store,
    botName: "bot",
    token: "dummy",
    allowedUserIds: [5],
    autoPoll: false,
    transcribe: async () => {
      throw new Error("private diagnostic");
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/getUpdates"))
        return ok([update(1, { voice: { file_id: "v" } })]);
      if (String(url).endsWith("/getFile"))
        return ok({ file_path: "voice.ogg" });
      if (String(url).endsWith("/voice.ogg")) return new Response("abc");
      return ok(true);
    },
  });
  t.after(async () => {
    await channel.stop();
    store.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const received: InboundMessage[] = [];
  await channel.start(async (message) => {
    received.push(message);
  }, workspace);
  await channel.pollOnce();
  assert.equal(received[0]?.audio, undefined);
  assert.match(received[0]!.text, /transcription unavailable/);
  assert.doesNotMatch(received[0]!.text, /private diagnostic/);
  assert.equal(readFileSync(received[0]!.attachments![0]!.path, "utf8"), "abc");
});

for (const restart of [false, true]) {
  test(`rejected album replays ${restart ? "after restart" : "in memory"} before acknowledgment`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const store = new Store(":memory:");
    t.after(() => store.close());
    const key = "telegram:offset:bot";
    store.setKv(key, "12");
    const offsets: number[] = [];
    let attempts = 0;
    const start = async () => {
      const channel = new TelegramChannel({
        store,
        botName: "bot",
        token: "dummy",
        allowedUserIds: [5],
        autoPoll: false,
        log: { info() {}, warn() {}, error() {} },
        fetchImpl: async (url, init) => {
          if (!String(url).endsWith("/getUpdates")) return ok(true);
          const { offset } = JSON.parse(String(init?.body));
          offsets.push(offset);
          return ok(
            offset <= 12
              ? [update(12, { document: doc, media_group_id: "1" })]
              : [],
          );
        },
      });
      await channel.start(async () => {
        if (++attempts === 1) throw new Error("dispatch failed");
      });
      return channel;
    };
    const dispatch = async () => {
      t.mock.timers.tick(400);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    let channel = await start();
    t.after(() => channel.stop());
    await channel.pollOnce();
    await dispatch();
    assert.equal(attempts, 1);
    if (restart) {
      await channel.stop();
      channel = await start();
    }
    await channel.pollOnce();
    assert.deepEqual(offsets, [12, 12]);
    assert.equal(store.getKv(key), "12");
    await dispatch();
    assert.equal(attempts, 2);
    assert.equal(store.getKv(key), "13");
  });
}
