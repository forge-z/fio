import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ChannelNotSent,
  ChannelOffline,
  type Channel,
} from "../src/channels/channel.js";
import { deliverFile } from "../src/files/delivery.js";
import { Store } from "../src/store.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-send-"));
  const scope = join(dir, "scope");
  mkdirSync(scope, { mode: 0o700 });
  writeFileSync(join(scope, "result.zip"), "data");
  const calls: Parameters<Channel["sendMedia"]>[] = [];
  const channel: Channel = {
    async start() {},
    async stop() {},
    async typing() {},
    async sendText() {
      return {};
    },
    id: "telegram",
    async sendMedia(...args: Parameters<Channel["sendMedia"]>) {
      calls.push(args);
      return { messageId: "123" };
    },
  };
  const options = {
    store: new Store(join(dir, "db")),
    channel,
    scope,
    botName: "one",
    chatId: "-42",
    threadId: 3,
    turnId: "5",
    active: () => true,
  };
  t.after(() => {
    options.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { options, calls };
}

const input = { path: "result.zip", caption: "Report" };

test("send_file sends bytes to the bound topic and deduplicates by content across restarts", async (t) => {
  const { options, calls } = fixture(t);
  const sending = deliverFile(options, input);
  await assert.rejects(deliverFile(options, input));
  assert.equal(await sending, "123");
  assert.deepEqual(calls, [
    [
      "-42",
      {
        kind: "document",
        data: Buffer.from("data").toString("base64"),
        filename: "result.zip",
        mimeType: "application/zip",
        caption: "Report",
      },
      { threadId: 3 },
    ],
  ]);
  options.store.close();
  options.store = new Store(options.store.file);
  writeFileSync(join(options.scope, "copy.zip"), "data");
  assert.equal(await deliverFile(options, { path: "copy.zip" }), "123");
  assert.equal(calls.length, 1);
  for (const change of [
    { botName: "two" },
    { chatId: "8" },
    { threadId: 4 },
    { turnId: "6" },
  ])
    await deliverFile({ ...options, ...change }, input);
  writeFileSync(join(options.scope, input.path), "other");
  await deliverFile(options, input);
  assert.equal(calls.length, 6);
});

test("unknown outcomes stay blocked after restart and errors are sanitized", async (t) => {
  const { options } = fixture(t);
  let attempts = 0;
  options.channel.sendMedia = async () => {
    attempts++;
    throw new Error("sensitive transport details");
  };
  await assert.rejects(deliverFile(options, input), (error) => {
    assert.doesNotMatch(String(error), /sensitive/);
    return true;
  });
  options.store.close();
  options.store = new Store(options.store.file);
  await assert.rejects(deliverFile(options, input));
  await assert.rejects(deliverFile({ ...options, turnId: "retry" }, input));
  assert.equal(attempts, 1);
  for (const messageId of [undefined, "", "0", "-1", "bad"]) {
    writeFileSync(join(options.scope, input.path), String(messageId));
    options.channel.sendMedia = async () => ({ messageId });
    await assert.rejects(
      deliverFile({ ...options, turnId: String(messageId) }, input),
    );
  }
});

test("rejects malformed or redirected requests and expired turns before transport", async (t) => {
  const { options, calls } = fixture(t);
  for (const invalid of [
    null,
    [],
    {},
    Object.create(input),
    { path: 42 },
    { ...input, chatId: "9" },
    { ...input, url: "x" },
    { ...input, caption: 3 },
    { ...input, caption: "x".repeat(1025) },
    { ...input, kind: "voice" },
  ])
    await assert.rejects(deliverFile(options, invalid));
  let checks = 0;
  await assert.rejects(
    deliverFile({ ...options, active: () => ++checks === 1 }, input),
  );
  assert.equal(calls.length, 0);
});

test("a known non-delivery can be explicitly retried", async (t) => {
  const { options } = fixture(t);
  const send = options.channel.sendMedia;
  for (const error of [new ChannelOffline(), new ChannelNotSent()]) {
    options.channel.sendMedia = async () => {
      throw error;
    };
    await assert.rejects(deliverFile(options, input), /not sent/);
  }
  options.channel.sendMedia = send;
  assert.equal(await deliverFile(options, input), "123");
});
