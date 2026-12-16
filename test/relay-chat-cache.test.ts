import assert from "node:assert/strict";
import { test } from "node:test";
import type { InboundMessage } from "../src/channels/channel.js";
import { fakeBot, harness, withDir } from "./helpers.js";

const CAP = 256;

function topic(threadId: number): InboundMessage {
  return {
    channel: "telegram",
    chatId: "-100123",
    senderId: "42",
    threadId,
    messageId: String(threadId),
    text: "hello",
  };
}

test("Relay evicts least-recently-used idle topics without dropping a live topic", async () => {
  await withDir("fio-chat-cache-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      const chats = h.relay["chats"];
      assert.equal(chats.size, 0);
      await h.relay.receive(topic(1));
      await h.relay.idle();
      const live = h.relay["chat"](topic(1));
      assert.ok(live.agent?.alive);
      const refreshed = h.relay["chat"](topic(2));
      const oldest = h.relay["chat"](topic(3));
      for (let i = 4; i <= CAP; i++) h.relay["chat"](topic(i));
      assert.equal(h.relay["chat"](topic(2)), refreshed);
      h.relay["chat"](topic(CAP + 1));
      assert.equal(chats.size, CAP);
      assert.equal(chats.get(live.key), live);
      assert.equal(chats.get(refreshed.key), refreshed);
      assert.ok(!chats.has(oldest.key));
      assert.notEqual(h.relay["chat"](topic(3)), oldest);
    } finally {
      await h.close();
    }
  });
});

test("Relay permits overflow when no topic is idle and trims after a failed queued selection", async () => {
  await withDir("fio-chat-cache-busy-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let releaseRemaining!: () => void;
    const remaining = new Promise<void>((resolve) => {
      releaseRemaining = resolve;
    });
    try {
      const chats = h.relay["chats"];
      const oldest = h.relay["chat"](topic(1));
      h.relay["scheduleSelection"](oldest, async () => {
        await done;
        throw new Error("selection failed");
      });
      for (let i = 2; i <= CAP + 1; i++) {
        const chat = h.relay["chat"](topic(i));
        h.relay["schedule"](chat, () => remaining);
      }
      await Promise.resolve();
      assert.equal(oldest.pendingSelections.size, 0);
      assert.equal(chats.get(oldest.key), oldest);
      assert.equal(chats.size, CAP + 1);
      finish();
      await oldest.chain;
      assert.equal(chats.size, CAP);
      assert.ok(!chats.has(oldest.key));
      assert.ok(h.logs.some((line) => line.includes("selection failed")));
    } finally {
      finish();
      releaseRemaining();
      await h.close();
    }
  });
});
