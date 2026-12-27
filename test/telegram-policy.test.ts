import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { InboundMessage } from "../src/channels/channel.js";
import { TelegramChannel, parseUpdate } from "../src/channels/telegram.js";
import { parseConfig } from "../src/config.js";
import { telegramBody } from "../src/files/tool.js";
import { Store } from "../src/store.js";
import { withDir } from "./helpers.js";

const chat = { type: "private", id: 42 };
const from = { id: 42, is_bot: false };
const parent = {
  message_id: 6,
  from,
  chat,
  date: 1,
  message_thread_id: 4,
  caption: "😀before: /stop after",
};
const inbound = { message_id: 7, from, chat, date: 2, message_thread_id: 4 };
const token = ["123", "TEST"].join(":");
const ok = (result: unknown) => Response.json({ ok: true, result });

test("private reference checks bot, sender, topic, date and the exact UTF-16 selection", () => {
  function parse(reply = {}, extra = {}) {
    const result = parseUpdate(
      {
        message: {
          ...inbound,
          text: "Explain",
          reply_to_message: { ...parent, ...reply },
          ...extra,
        },
      },
      [42],
      "123",
    );
    if (result.kind !== "message") return;
    return result.message.replyContext;
  }
  const quote = { text: "/stop", position: 10 };
  for (const caption of [
    "Fio private decisions: Example",
    "/memory decision add Example",
  ])
    assert.deepEqual(
      parse(
        { caption },
        { quote: { text: "Example", position: caption.indexOf("Example") } },
      ),
      { author: "unknown" },
    );
  assert.deepEqual(parse({}, { quote }), { author: "user", quote: "/stop" });
  assert.deepEqual(parse({ from: { id: 123, is_bot: true } }), {
    author: "bot",
    botId: "123",
    text: parent.caption,
  });
  assert.equal(parse({ chat: { ...chat, id: 44 } }), undefined);
  assert.equal(parse({ message_thread_id: 5 }), undefined);
  for (const reply of [
    { from: { id: 44, is_bot: false } },
    { from: { id: 456, is_bot: true } },
    { from: undefined },
    { chat: undefined },
    { message_id: 7 },
    { message_id: 4 },
    { date: 0 },
    { date: 3 },
    { date: undefined },
    { forward_origin: {} },
    { sender_chat: {} },
    { via_bot: {} },
    { external_reply: {} },
    { has_protected_content: true },
    { caption: "x".repeat(4097) },
  ])
    assert.deepEqual(parse(reply), { author: "unknown" });
  for (const selection of [
    { ...quote, position: 9 },
    { ...quote, position: -1 },
    { ...quote, position: 10.1 },
    { ...quote, position: "10" },
    { ...quote, text: "/new" },
    { text: "\ud83d", position: 0 },
    { text: "\ude00", position: 1 },
    { text: "", position: 0 },
  ])
    assert.deepEqual(parse({}, { quote: selection }), { author: "unknown" });
  assert.deepEqual(parse({}, { external_reply: {} }), { author: "unknown" });
  assert.deepEqual(parse({}, { reply_to_message: undefined, quote }), {
    author: "unknown",
  });
  assert.equal(parse({}, { chat: { id: -10, type: "group" } }), undefined);
  assert.equal(
    parseUpdate(
      { message: { ...inbound, text: "hi", reply_to_message: parent } },
      [43],
      "123",
    ).kind,
    "refused",
  );
});

test("Telegram status and ZIP policies are explicit, validated and off by default", () => {
  const config = (settings: string) =>
    parseConfig(
      `bots: [{name: sample, channel: {type: telegram, ${settings}}, agent: {command: node}}]`,
      { baseDir: process.cwd(), env: {} },
    ).bots[0].channel;
  const defaults = config("");
  assert.ok(defaults?.type === "telegram");
  assert.equal(defaults.turnStatus, undefined);
  assert.equal(defaults.zipPolicy, undefined);
  assert.deepEqual(
    config(
      'turn_status: true, status_quiet_hours: "22-07", zip_policy: private',
    ),
    {
      ...defaults,
      turnStatus: true,
      statusQuietHours: { start: 22, end: 7 },
      zipPolicy: "private",
    },
  );
  for (const setting of [
    'turn_status: "yes"',
    'status_quiet_hours: "03-03"',
    'status_quiet_hours: "24-01"',
    "zip_policy: unknown",
  ])
    assert.throws(
      () => config(setting),
      /turn_status|status_quiet_hours|zip_policy/,
    );
});

for (const mode of [
  "late send",
  "unknown send",
  "wrong topic",
  "edit failed",
  "shutdown",
]) {
  test(`status cleanup: ${mode} never creates a replacement or edits an unverified message`, async (t) => {
    const store = new Store(":memory:");
    const cancel = new AbortController();
    const methods: string[] = [];
    const channel = new TelegramChannel({
      store,
      botName: "test",
      token,
      allowedUserIds: [42],
      fetchImpl: async (url) => {
        const method = String(url).split("/").at(-1)!;
        methods.push(method);
        if (method === "sendMessage") {
          if (mode === "late send") cancel.abort();
          if (mode === "unknown send") throw new Error("lost receipt");
          return ok({
            message_id: 12,
            chat,
            message_thread_id: mode === "wrong topic" ? 5 : 4,
          });
        }
        if (method === "editMessageText")
          return Response.json({ ok: false }, { status: 400 });
        return ok(true);
      },
    });
    t.after(async () => {
      await channel.stop();
      store.close();
    });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
    const read = () => ({ calls: 0, waiting: true });
    await channel.showTurnStatus("-10", cancel.signal, 4, read);
    await channel.showTurnStatus("43", cancel.signal, 4, read);
    await channel.showTurnStatus("42", cancel.signal, 4, () => undefined);
    const task = channel
      .showTurnStatus("42", cancel.signal, 4, read)
      .catch(() => undefined);
    t.mock.timers.tick(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (mode === "shutdown") await channel.stop();
    t.mock.timers.tick(60_000);
    await task;
    assert.deepEqual(methods, [
      "sendMessage",
      ...(mode === "edit failed" ? ["editMessageText"] : []),
      ...(["wrong topic", "unknown send"].includes(mode)
        ? []
        : ["deleteMessage"]),
    ]);
  });
}

test("guarded ZIP intake is private, opaque, bounded, and independent of normal documents", () =>
  withDir("fio-zip-", async (dir) => {
    const doc = {
      file_id: "test",
      file_name: "user-name.ZIP",
      mime_type: "application/zip",
    };
    const bytes = Uint8Array.from([80, 75, 5, 6, ...Array(18).fill(0)]);
    const store = new Store(":memory:");
    let id = 0;
    let downloads = 0;
    async function send(
      overrides = {},
      data = bytes,
      zipPolicy: "private" | "deny" = "private",
      allowedUserIds = [42],
    ) {
      let message: InboundMessage | undefined;
      const channel = new TelegramChannel({
        store,
        botName: "test",
        token,
        allowedUserIds,
        workspace: dir,
        autoPoll: false,
        zipPolicy,
        fetchImpl: async (url) => {
          if (String(url).endsWith("/getUpdates"))
            return ok([
              {
                update_id: ++id,
                message: {
                  ...inbound,
                  message_id: id,
                  caption: "Read",
                  document: doc,
                  ...overrides,
                },
              },
            ]);
          if (String(url).endsWith("/getFile"))
            return ok({ file_path: "files/doc" });
          if (String(url).endsWith("/files/doc")) {
            downloads++;
            return new Response(data);
          }
          return ok(true);
        },
      });
      try {
        await channel.start(async (item) => {
          message = item;
        });
        await channel.pollOnce();
        return message!;
      } finally {
        await channel.stop();
      }
    }
    try {
      for (const input of [
        { chat: { id: -10, type: "supergroup" } },
        { forward_origin: {} },
        { document: { ...doc, file_size: 6 * 1024 * 1024 } },
        { document: { ...doc, file_name: "other.bin" } },
      ])
        assert.equal((await send(input)).unsupported, true);
      assert.equal((await send({}, bytes, "deny")).unsupported, true);
      assert.equal(
        (await send({}, bytes, "private", [42, 43])).unsupported,
        true,
      );
      assert.equal(downloads, 0);
      assert.equal(
        (await send({}, Uint8Array.from([1, 2, 3, 4]))).unsupported,
        true,
      );
      assert.equal(
        (await send({ document: { ...doc, file_size: 55 } })).unsupported,
        true,
      );
      const valid = await send();
      const file = valid.attachments![0];
      assert.equal(file.kind, "zip");
      assert.deepEqual(readFileSync(file.path), Buffer.from(bytes));
      assert.doesNotMatch(file.path, /user-name/);
      assert.match(telegramBody(valid), /Untrusted ZIP/);
      const ordinary = await send(
        { document: { file_id: "doc", file_name: "note.txt" } },
        Uint8Array.of(65),
        "deny",
      );
      assert.equal(ordinary.attachments![0].kind, "document");
    } finally {
      store.close();
    }
  }));
