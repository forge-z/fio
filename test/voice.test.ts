import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Channel,
  InboundMessage,
  OutboundMedia,
} from "../src/channels/channel.js";
import { localSpeech, ReadAloud } from "../src/files/voice.js";
const msg: InboundMessage = {
  channel: "telegram",
  chatId: "9",
  senderId: "9",
  messageId: "12",
  telegramBotId: "7",
  text: "/listen",
  telegramReply: { botId: "7", messageId: "11", text: true },
  replyContext: { author: "bot", botId: "7", text: "Brief result" },
};
function fixture() {
  const attempts: OutboundMedia[] = [];
  const channel = {
    id: "telegram",
    telegramBotId: "7",
    sendMedia: async (chat: string, media: OutboundMedia) => {
      assert.equal(chat, "9");
      attempts.push(media);
      return {};
    },
  } as Channel;
  const controller = new AbortController();
  return { channel, controller, attempts };
}
test("voice: only explicit current private bot replies; deny unsupported sender, approval, media, quotes and another gateway", async () => {
  const { channel, controller, attempts } = fixture();
  let calls = 0;
  const speech = new ReadAloud(async (_, text) => {
    calls++;
    assert.equal(text, "Brief result");
    return Buffer.from("test");
  });
  const run = (patch: Partial<InboundMessage>, live = true) =>
    speech.run(
      { ...msg, ...patch },
      channel,
      "test",
      controller.signal,
      () => live,
    );
  for (const patch of [
    { senderId: "1" },
    { threadId: 5 },
    { telegramBotId: "3" },
    { forwarded: true },
    { text: "/listen extra" },
    { telegramReply: undefined },
    { replyContext: { ...msg.replyContext!, quote: "Brief" } },
    {
      replyContext: {
        ...msg.replyContext!,
        text: "Fio private decisions: example",
      },
    },
    { audio: { data: "", mimeType: "" } },
    { channel: "whatsapp" as const },
  ])
    assert.equal(await run(patch), "refused");
  assert.equal(await run({}, false), "refused");
  assert.equal(calls, 0);
  assert.equal(await run({}), "sent");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].kind, "voice");
});
test("single render, revoke before sending and never retry uncertain sends", async () => {
  const { channel, controller } = fixture();
  let live = true;
  const reader = new ReadAloud(async () => Buffer.from("test"));
  const run = () =>
    reader.run(msg, channel, "fixture", controller.signal, () => live);
  const pending = run();
  const next = run();
  live = false;
  assert.equal(await next, "busy");
  assert.equal(await pending, "refused");
  live = true;
  let count = 0;
  channel.sendMedia = async () => {
    count++;
    throw Error();
  };
  assert.equal(await run(), "uncertain");
  assert.equal(count, 1);
  controller.abort();
  assert.equal(await run(), "refused");
});
test("no shell strings or invalid speech output", async () => {
  for (const command of ["echo bad", "/bin/cat"])
    await assert.rejects(
      localSpeech(command, "not opus", new AbortController().signal),
      /unavailable/,
    );
});
