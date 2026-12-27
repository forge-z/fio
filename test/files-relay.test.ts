import { test } from "node:test";
import assert from "node:assert/strict";
import type { Channel, InboundMessage } from "../src/channels/channel.js";
import type { Store } from "../src/store.js";
import { flushOutbox } from "../src/relay.js";
import { fileTurnAllowed } from "../src/files/tool.js";

test("the outbox forwards the stored topic on Telegram text replies", async () => {
  const row = {
    id: 1,
    chat_id: "-42",
    thread_id: 7,
    telegram_sender_ids: "10",
    schedule_id: null,
    team_task_id: null,
    channel: "telegram",
    text: "ok",
    reply_to: null,
  };
  const store = {
    all: () => [row],
    run: () => ({ changes: 1 }),
  } as unknown as Store;
  const calls: unknown[] = [];
  const channel = {
    id: "telegram",
    sendText: async (...args: unknown[]) => {
      calls.push(args);
      return {};
    },
  } as unknown as Channel;
  await flushOutbox(store, "test", channel, console, (id) => id === "10");
  assert.deepEqual(calls, [["-42", "ok", { threadId: 7 }]]);
});

test("only ordinary same-topic Telegram turns with still-authorized senders can send files", () => {
  const first: InboundMessage = {
    channel: "telegram",
    chatId: "-10",
    senderId: "42",
    threadId: 1,
    messageId: "8",
    text: "ok",
  };
  const allowed = (message: InboundMessage) =>
    fileTurnAllowed([first, message], "-10", 1, (id) => id === "42");
  assert.ok(allowed(first));
  for (const change of [
    { channel: "whatsapp" as const },
    { threadId: undefined },
    { threadId: 2 },
    { chatId: "-11" },
    { senderId: "43" },
    { callbackData: "click" },
    { unsupported: true },
  ])
    assert.equal(allowed({ ...first, ...change }), false);
  assert.equal(
    fileTurnAllowed([{ ...first, chatId: "11" }], "11", 1, () => true),
    false,
  );
});
