import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { TelegramChannel } from "../src/channels/telegram.js";
import type { InboundMessage } from "../src/channels/channel.js";
import { withDir } from "./helpers.js";
const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 128, 9]);
const ok = (result: unknown) => Response.json({ ok: true, result });
test("Telegram downloads only authorized archive updates and commits the poll offset across reopen", async () =>
  withDir("tg-files-", async (dir) => {
    const db = join(dir, "fio.sqlite");
    const received: InboundMessage[] = [];
    const ids: string[] = [];
    const offsets: number[] = [];
    const update = (id: number) => ({
      update_id: id,
      message: {
        message_id: id,
        date: 1800000000,
        chat: { id, type: "private" },
        from: { id, is_bot: false, first_name: "Ana" },
        document: {
          file_id: "doc" + id,
          file_unique_id: "key" + id,
          file_size: bytes.length,
          file_name: "archive.zip",
          mime_type: "application/zip",
        },
        caption: "inspect",
      },
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url.includes("/getUpdates")) {
        offsets.push(
          Number(body.offset ?? new URL(url).searchParams.get("offset")),
        );
        return ok(offsets.length === 1 ? [update(1000), update(1001)] : []);
      }
      if (url.endsWith("/getFile")) {
        ids.push(body.file_id);
        return ok({
          file_id: body.file_id,
          file_path: "documents/file_1.zip",
          file_size: bytes.length,
        });
      }
      if (url.endsWith("/documents/file_1.zip")) return new Response(bytes);
      return ok(true);
    };
    for (let i = 0; i < 2; i++) {
      const store = new Store(db);
      const channel = new TelegramChannel({
        botName: "tg",
        token: "fake",
        workspace: dir,
        allowedUserIds: [1001],
        store,
        fetchImpl,
        autoPoll: false,
      });
      try {
        await channel.start(async (item) => {
          received.push(item);
        });
        await channel.pollOnce();
      } finally {
        await channel.stop();
        store.close();
      }
    }
    assert.deepEqual(ids, ["doc1001"]);
    assert.equal(offsets[1], 1002);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.text, "inspect");
    assert.ok(!received[0]?.unsupported);
    assert.deepEqual(readFileSync(received[0]!.attachments![0]!.path), bytes);
  }));
import { readFileSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { Relay } from "../src/relay.js";
import { fakeBot, readAgentLog, T0 } from "./helpers.js";

for (const lost of [false, true])
  test(
    "ACP to real stdio MCP to Telegram multipart: " +
      (lost ? "lost response is not retried" : "topic and bytes survive"),
    async () =>
      withDir("tg-mcp-", async (dir) => {
        const { fileScope } = await import("../src/files/workspace.js");
        const root = fileScope(dir, "test", "-1009", 37);
        mkdirSync(root, { recursive: true });
        const archive = join(root, "bundle.zip");
        writeFileSync(archive, bytes);
        writeFileSync(join(root, ".env"), bytes);
        symlinkSync(archive, join(root, "alias.zip"));
        const other = fileScope(dir, "test", "-1009", 38);
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, "foreign.zip"), bytes);
        const request = {
          path: "bundle.zip",
          kind: "document",
          caption: "result",
        };
        writeFileSync(join(dir, "report.csv"), "a,b");
        const args = [
          { path: "report.csv" },
          { path: join(dir, "report.csv") },
          { path: ".env" },
          { path: "alias.zip" },
          { path: join(other, "foreign.zip") },
          { ...request, chat_id: "1001" },
          request,
          ...(lost ? [request] : []),
        ];
        const bot = fakeBot(dir, {}, { FAKE_FILES: JSON.stringify(args) });
        const token = ["123456", "fixtureonly"].join(":");
        const uploads: FormData[] = [];
        const fetchImpl: typeof fetch = async (input, init) => {
          const url = String(input);
          if (url.includes("/getUpdates"))
            return ok([
              {
                update_id: 100,
                message: {
                  message_id: 23,
                  date: 1800000000,
                  chat: { id: -1009, type: "supergroup", is_forum: true },
                  from: { id: 1001, is_bot: false, first_name: "Ana" },
                  message_thread_id: 37,
                  is_topic_message: true,
                  text: "share the archive",
                },
              },
            ]);
          if (url.endsWith("/sendDocument")) {
            uploads.push(await new Request(url, init).formData());
            if (lost) throw new Error("connection lost " + token);
          }
          return ok({
            message_id: 251,
            chat: { id: -1009 },
            message_thread_id: 37,
          });
        };
        const store = new Store(join(dir, "fio.sqlite"));
        const channel = new TelegramChannel({
          botName: bot.name,
          workspace: dir,
          token,
          allowedUserIds: [1001],
          store,
          fetchImpl,
          autoPoll: false,
        });
        const relay = new Relay({ bot, store, channel });
        try {
          await relay.start();
          await channel.pollOnce();
          await relay.idle();
          const log = readAgentLog(dir);
          const results = log.filter((x) => x.method === "files/result");
          assert.equal(
            results.length,
            args.length,
            JSON.stringify(log.map((x) => x.method)),
          );
          assert.ok(!JSON.stringify(log).includes(token));
          assert.ok(!JSON.stringify(log).includes(bytes.toString("base64")));
          assert.deepEqual(
            results.map((x) => Boolean(x.params.isError)),
            [true, true, true, true, true, true, lost, ...(lost ? [true] : [])],
          );
          for (const result of results.slice(0, 2)) {
            const error = JSON.stringify(result.params);
            assert.ok(
              error.includes(root),
              "provide the conversation directory",
            );
            assert.ok(!error.includes("report.csv"));
          }
          assert.equal(uploads.length, 1);
          const form = uploads[0]!;
          assert.equal(form.get("chat_id"), "-1009");
          assert.equal(form.get("message_thread_id"), "37");
          assert.equal(form.get("caption"), "result");
          const file = form.get("document") as File;
          assert.equal(file.name, "bundle.zip");
          assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
          assert.match(
            JSON.stringify(results[6]?.params),
            lost ? /uncertain|unconfirmed|unknown|ambiguous/i : /251/,
          );
        } finally {
          await relay.stop();
          store.close();
        }
      }),
  );

test("optional local transcription receives exact voice bytes on stdin and has no bot environment", async () =>
  withDir("tg-voice-", async (dir) => {
    const { localTranscriber } = await import("../src/files/transcribe.js");
    const filter = join(dir, "voice-filter");
    writeFileSync(
      filter,
      [
        "#!/bin/sh",
        'test -z "$BOT_TOKEN" || exit 1',
        'od -An -v -tx1 | tr -d "[:space:]"',
      ].join(String.fromCharCode(10)),
      { mode: 0o700 },
    );
    assert.equal(await localTranscriber(filter)!(bytes), bytes.toString("hex"));
    await assert.rejects(localTranscriber(join(dir, "unavailable"))!(bytes));
  }));

test("album admission rolls back its dedupe record when chat storage fails", async () =>
  withDir("tg-admit-", async (dir) => {
    const store = new Store(":memory:");
    const bot = fakeBot(dir);
    const channel = new TelegramChannel({
      botName: bot.name,
      token: "fake",
      allowedUserIds: [1001],
      store,
      autoPoll: false,
      fetchImpl: async () => ok(true),
    });
    const relay = new Relay({ bot, store, channel });
    try {
      await relay.start();
      store.db.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON chats BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END",
      );
      await assert.rejects(
        relay.receive({
          channel: "telegram",
          chatId: "1001",
          senderId: "1001",
          messageId: "22",
          mediaGroupId: "album",
          text: "inspect",
        }),
        /simulated write failure/,
      );
      assert.equal(store.get("SELECT message_id FROM inbound"), undefined);
    } finally {
      await relay.stop();
      store.close();
    }
  }));

test("a non-album update can be retried after an admission write fails", async () =>
  withDir("tg-admit-retry-", async (dir) => {
    const store = new Store(":memory:");
    const bot = fakeBot(dir);
    const channel = new TelegramChannel({
      botName: bot.name,
      token: "fake",
      allowedUserIds: [1001],
      store,
      autoPoll: false,
      fetchImpl: async () => ok({ message_id: 45 }),
    });
    const relay = new Relay({ bot, store, channel });
    const inbound: InboundMessage = {
      channel: "telegram",
      chatId: "1001",
      senderId: "1001",
      messageId: "22",
      text: "inspect",
    };
    try {
      await relay.start();
      store.db.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON chats BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END",
      );
      await assert.rejects(relay.receive(inbound), /simulated write failure/);
      assert.equal(store.get("SELECT message_id FROM inbound"), undefined);

      store.db.exec("DROP TRIGGER refuse");
      await relay.receive(inbound);
      await relay.idle();
      assert.deepEqual(
        store.get<{ message_id: string }>("SELECT message_id FROM inbound")
          ?.message_id,
        "22",
      );
      assert.equal(
        readAgentLog(dir).filter((entry) => entry.method === "session/prompt")
          .length,
        1,
      );
    } finally {
      await relay.stop();
      store.close();
    }
  }));

test("late album parts survive replay with a previously admitted first part", async () =>
  withDir("tg-late-", async (dir) => {
    const db = join(dir, "db");
    const bot = fakeBot(dir);
    const old = new Store(db);
    old.markInbound(bot.name, "1001", "1", T0 - 1);
    old.close();
    const store = new Store(db);
    const downloads: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/getUpdates"))
        return ok(
          [1, 2, 3].map((id) => ({
            update_id: id,
            message: {
              message_id: id,
              chat: { id: 1001, type: "private" },
              from: { id: 1001, is_bot: false },
              media_group_id: "album",
              document: {
                file_id: "doc" + id,
                file_name: "a.zip",
                file_size: bytes.length,
              },
            },
          })),
        );
      if (url.endsWith("/getFile")) {
        downloads.push(JSON.parse(String(init?.body)).file_id);
        return ok({ file_path: "d.zip" });
      }
      if (url.endsWith("/d.zip")) return new Response(bytes);
      return ok({ message_id: 45 });
    };
    const channel = new TelegramChannel({
      botName: bot.name,
      token: "fake",
      allowedUserIds: [1001],
      store,
      autoPoll: false,
      fetchImpl,
    });
    const relay = new Relay({ bot, store, channel, now: () => T0 });
    try {
      await relay.start();
      await channel.pollOnce();
      await new Promise((resolve) => setTimeout(resolve, 750));
      await relay.idle();
      assert.deepEqual(downloads, ["doc2", "doc3"]);
      assert.equal(store.all("SELECT message_id FROM inbound").length, 3);
      const prompts = readAgentLog(dir).filter(
        (x) => x.method === "session/prompt",
      );
      assert.equal(prompts.length, 1);
      assert.ok(!JSON.stringify(prompts).includes(bytes.toString("base64")));
      assert.equal(JSON.stringify(prompts).split("a.zip").length, 3);
    } finally {
      await relay.stop();
      store.close();
    }
  }));
