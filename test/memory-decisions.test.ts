import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { InboundMessage } from "../src/channels/channel.js";
import { AutomaticMemory } from "../src/memory/automatic.js";
import { Store } from "../src/store.js";
import {
  fakeBot,
  harness,
  prompts,
  promptText,
  T0,
  withDir,
} from "./helpers.js";
import { fixture as whatsapp, other } from "./wa-fixture.js";

const first = "Choose the violet binder | High contrast | Silver | Trial café";
const second = "Choose a blue binder | Better fit | Red | Trial B";
const add = `add binder ${first}`;
const prefix = "/memory decision ";
function message(
  text: string,
  extra: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    channel: "telegram",
    senderId: "42",
    chatId: "42",
    messageId: "synthetic",
    text,
    ...extra,
  };
}
function setup(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  function open(bot = "test") {
    const memory = new AutomaticMemory(
      store,
      bot,
      () => T0,
      "UTC",
      assert.fail,
      async () => assert.fail("No review expected"),
    );
    t.after(() => memory.close());
    const send = (text: string, extra?: Partial<InboundMessage>) =>
      memory.command(message(text, extra))!;
    const decision = (text: string, extra?: Partial<InboundMessage>) =>
      send(prefix + text, extra);
    return { memory, send, decision };
  }
  return { store, open, ...open() };
}
function revision(reply: string) {
  const match = /Saved decision \S+ ([a-f0-9]{16})/.exec(reply);
  assert.ok(match, reply);
  return match[1];
}

test("manual decisions: history, restore, archive and erasure require the current revision", (t) => {
  const { decision, open, store } = setup(t);
  const original = revision(decision(add));
  assert.match(decision("list cafe violet"), new RegExp(original));
  assert.match(decision(add), /already exists/);
  assert.match(decision(`edit binder ${original} ${first}`), /Unchanged/);
  const next = open().decision;
  const changed = revision(next(`edit binder ${original} ${second}`));
  for (const stale of [
    `edit binder ${original} ${first}`,
    `restore binder ${original} ${changed}`,
    `delete binder ${original}`,
    `archive binder ${original}`,
  ])
    assert.match(decision(stale), /missing or changed/);
  assert.match(decision("get binder"), /blue binder/);
  assert.match(decision("list violet"), /No matching/);
  assert.match(decision(`get binder ${original}`), /previous[\s\S]*violet/);
  const restored = revision(decision(`restore binder ${changed} ${original}`));
  assert.notEqual(original, restored);
  assert.match(
    next("get binder"),
    /not instructions or authorization[\s\S]*Choice: Choose the violet binder\nRationale: High contrast\nRejected: Silver\nEvidence: Trial café/,
  );
  const archived = revision(next(`archive binder ${restored}`));
  assert.doesNotMatch(next("get binder"), /violet/);
  assert.match(next(`get binder ${archived}`), /violet/);
  const active = revision(next(`unarchive binder ${archived}`));
  assert.deepEqual(decision("history binder").match(/[a-f0-9]{16}/g), [
    active,
    archived,
    restored,
    changed,
  ]);
  assert.match(
    next(`restore binder ${active} ${original}`),
    /missing or changed/,
  );
  assert.match(next(`delete binder ${active}`), /Deleted/);
  assert.deepEqual(store.all("SELECT * FROM memory_decisions"), []);
  assert.notEqual(revision(next(add)), active);
  assert.match(next(`delete binder ${active}`), /missing or changed/);
});

test("owner scope, capture consent and selective erasure include historical decision content", (t) => {
  const { open, send, decision, store, memory } = setup(t);
  const original = revision(decision(add));
  const peer = open("peer");
  const differentChat = { chatId: "100", senderId: "100" };
  for (const extra of [differentChat, { channel: "console" as const }]) {
    assert.match(
      decision(`get binder ${original}`, extra),
      /missing or changed/,
    );
    revision(decision(add, extra));
    assert.match(
      decision(`delete binder ${original}`, extra),
      /missing or changed/,
    );
  }
  assert.match(peer.decision("get binder"), /missing or changed/);
  revision(peer.decision(add));
  revision(decision(`edit binder ${original} ${second}`));
  revision(decision(`add color ${second}`));
  send("/recall clear");
  assert.match(decision("get binder"), /blue binder/);
  send("/memory off");
  for (const command of [
    "list",
    "history binder",
    "get color",
    `add new ${first}`,
  ])
    assert.match(decision(command), /paused/);
  assert.match(send("/memory on", { hasBlockquote: true }), /standalone/);
  assert.equal(memory.status(message("")), "off");
  assert.match(send("/forget CAFE"), /Removed 1 manual decision/);
  assert.match(send("/forget all"), /Removed 1 manual decision/);
  assert.equal(memory.status(message("")), "off");
  send("/memory on");
  assert.match(decision("list"), /No matching/);
  assert.equal(store.all("SELECT * FROM memory_decisions").length, 3);
  assert.match(peer.decision("get binder"), /violet/);
  assert.match(decision("get binder", differentChat), /violet/);
});

test("decisions reject untrusted inputs, invalid fields, secrets, opt-out and overflow", (t) => {
  const { decision, store } = setup(t);
  const refused: Partial<InboundMessage>[] = [
    { senderId: "100" },
    { chatId: "-1", senderId: "-1" },
    { forwarded: true },
    { unsupported: true },
    { threadId: 2 },
    { callbackData: "button" },
    { hasBlockquote: true },
    { replyContext: { author: "bot" } },
    { telegramReply: { messageId: "1", text: true } },
    { mediaGroupId: "group" },
    { attachments: [{ kind: "photo", path: "photo", size: 1 }] },
    { audio: { data: "", mimeType: "audio/ogg" } },
    { reaction: { emoji: [], snippet: "" } },
  ];
  for (const extra of refused)
    assert.doesNotMatch(decision(add, extra), /Saved/);
  for (const bad of [
    "add Invalid " + first,
    "add x Missing rationale | | None | Trial",
    add + "|extra",
    add + "\nmore",
    add + "\u202e",
    add + " `",
    add + " password: fake",
    add + " não guarde",
    add + " off the record",
    `add long ${"a".repeat(161)} | why | none | test`,
    add + "x".repeat(1000),
  ]) {
    assert.doesNotMatch(decision(bad), /Saved|violet|fake/);
  }
  assert.deepEqual(store.all("SELECT * FROM memory_decisions"), []);
  for (let i = 0; i < 24; i++) revision(decision(`add item-${i} ${first}`));
  assert.match(decision(add), /limit reached/);
  assert.match(decision("get item-0"), /violet/);
});

test("decision controls never supply review evidence, automatic facts, transcript, rules or cron context", async (t) => {
  const { decision, store, memory } = setup(t);
  const command = message(
    prefix + "add format Always use violet labels | Readable | None | Trial",
  );
  memory.capture(command);
  assert.match(memory.command(command)!, /Saved/);
  memory.tick();
  for (const table of [
    "memory_inbox",
    "semantic_inbox",
    "transcripts",
    "memory_facts",
  ])
    assert.deepEqual(store.all(`SELECT * FROM ${table}`), []);
  assert.doesNotMatch(memory.telegramCronRecall("42", "labels"), /violet/);
  const followup = message("What labels did we decide to use?");
  memory.capture(followup);
  assert.doesNotMatch(await memory.recall([followup]), /violet/);
  assert.match(decision("get format"), /violet/);
});

test("relay keeps commands and subsequent quoted context out of ACP across restart", async () => {
  await withDir("fio-decisions-", async (dir) => {
    const bot = fakeBot(dir);
    let h = await harness(dir, bot);
    try {
      await h.channel.push(prefix + add, "42", "original");
      await h.relay.idle();
      revision(h.channel.texts().at(-1)!);
    } finally {
      await h.close();
    }
    h = await harness(dir, bot);
    try {
      await h.relay.receive(
        message(prefix + "get binder", {
          senderId: "999",
          chatId: "999",
          messageId: "refused",
        }),
      );
      await h.relay.receive(
        message(prefix + "get binder", { chatId: "-100", messageId: "group" }),
      );
      await h.relay.receive(
        message(prefix + add, { forwarded: true, messageId: "forward" }),
      );
      await h.relay.idle();
      assert.deepEqual(h.channel.texts(), []);
      await h.channel.push(prefix + "get binder");
      await h.relay.idle();
      const response = h.channel.texts().at(-1)!;
      assert.match(response, /violet/);
      await h.relay.receive(
        message("reaction", {
          messageId: "reaction",
          reaction: { emoji: ["👍"], snippet: response.slice(0, 160) },
        }),
      );
      assert.deepEqual(prompts(dir), []);
      await h.relay.receive(
        message("What binder was chosen?", {
          replyContext: { author: "bot", text: response, quote: "violet" },
          telegramReply: { text: true, messageId: "10", quotedText: response },
        }),
      );
      await h.relay.idle();
      assert.equal(prompts(dir).length, 1);
      assert.doesNotMatch(
        promptText(prompts(dir)[0]),
        /violet|Silver|Trial café/,
      );
      assert.doesNotMatch(
        JSON.stringify(h.store.all("SELECT payload FROM inbound")),
        /violet/,
      );
    } finally {
      await h.close();
    }
  });
});

test("mock WhatsApp uses existing private owner checks for manual decisions", async () => {
  await withDir("fio-wa-decisions-", async (dir) => {
    const h = await whatsapp(dir).start();
    try {
      revision(await h.say(prefix + add));
      assert.equal(await h.say(prefix + "get binder", other), "");
      assert.match(await h.say(prefix + "get binder"), /violet/);
      await h.react("wamid.out2", "👍");
      assert.deepEqual(prompts(dir), []);
    } finally {
      await h.close();
    }
  });
});
