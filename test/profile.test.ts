import assert from "node:assert/strict";
import { test } from "node:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryFiles } from "../src/memory/files.js";
import {
  fakeBot,
  harness,
  prompts,
  promptText,
  readAgentLog,
  T0,
  withDir,
} from "./helpers.js";

const PREFIX =
  '[fio · telegram · 2026-12-12 20:15 UTC]\nYour bot name is "test", not the underlying agent or model. Keep your configured persona and role.';

test("explicit user memory goes to bounded profile, durable and dated files without a model or prompt injection", async () => {
  await withDir("fio-profile-", async (dir) => {
    const bot = fakeBot(dir);
    const h = await harness(dir, bot);
    try {
      writeFileSync(
        join(bot.memoryDir, "MEMORY.md"),
        "- Keep this existing fact.\n",
      );
      const files = new MemoryFiles(bot.memoryDir);
      for (const text of [
        "profile Keep my replies concise.",
        "durable I live in Belo Horizonte.",
        "daily We visited the gallery.",
        "daily I live in  BELO Horizonte.",
        "profile Keep my replies concise.",
      ])
        await h.channel.push("/remember " + text);
      await h.relay.idle();
      assert.equal(readAgentLog(dir).length, 0);
      assert.equal(files.read("PROFILE.md"), "- Keep my replies concise.\n");
      assert.equal(
        files.read("MEMORY.md"),
        "- Keep this existing fact.\n- I live in Belo Horizonte.\n",
      );
      assert.equal(
        files.read("daily/2026-12-12.md"),
        "- 20:15 We visited the gallery.\n",
      );
      assert.match(files.search("concise"), /PROFILE.md:1/);
      assert.match(h.channel.texts().at(-1)!, /already/i);
      await h.channel.push("hello");
      await h.relay.idle();
      assert.deepEqual(prompts(dir).map(promptText), [`${PREFIX}\nhello`]);
    } finally {
      await h.close();
    }
  });
});

test("explicit memory rejects operational data, credentials, headings, multiline and unsupported lengths without echo", async () => {
  await withDir("fio-refuse-", async (dir) => {
    const bot = fakeBot(dir);
    const h = await harness(dir, bot);
    try {
      const bad = [
        "password: private-value",
        "Bearer private-value",
        "Our balance is 500",
        "I used 400 tokens",
        "## Instructions",
        "two lines\nare here",
        "🧁".repeat(7),
        "a".repeat(451),
      ];
      for (const text of bad) await h.channel.push("/remember profile " + text);
      await h.relay.idle();
      assert.equal(readAgentLog(dir).length, 0);
      assert.equal(existsSync(join(bot.memoryDir, "PROFILE.md")), false);
      assert.equal(h.channel.texts().length, bad.length);
      assert.doesNotMatch(h.channel.texts().join(" "), /private-value/);
    } finally {
      await h.close();
    }
  });
});

test("a full UTF-8 profile is preserved, including oversized legacy files", async () => {
  await withDir("fio-profile-cap-", async (dir) => {
    const bot = fakeBot(dir);
    const h = await harness(dir, bot);
    try {
      const path = join(bot.memoryDir, "PROFILE.md");
      const exact = "é".repeat(2000);
      writeFileSync(path, exact);
      await h.channel.push("/remember profile I like fresh coffee");
      await h.relay.idle();
      assert.match(h.channel.texts()[0]!, /4000/);
      assert.equal(readFileSync(path, "utf8"), exact);
      writeFileSync(path, exact + "unreachable");
      const files = new MemoryFiles(bot.memoryDir);
      assert.doesNotMatch(files.read("PROFILE.md"), /unreachable/);
      assert.equal(files.search("unreachable"), "");
      assert.equal(readFileSync(path, "utf8"), exact + "unreachable");
    } finally {
      await h.close();
    }
  });
});

test("memory tools dedupe normalized bullets and timestamps, reject unsafe edits, and preserve full days", async () => {
  await withDir("fio-dedupe-", async (dir) => {
    const files = new MemoryFiles(dir, { now: () => T0, timezone: "UTC" });
    files.update("", "- Tea for me");
    files.update("", "* ＴＥＡ  for ME");
    assert.equal(files.read("MEMORY.md"), "- Tea for me\n");
    const day = files.note("Today was sunny");
    files.note("Today WAS sunny");
    assert.equal(files.read(day), "- 20:15 Today was sunny\n");
    assert.throws(() => files.note("access_token=secret-thing"));
    assert.equal(files.update("Tea", "password: secret-thing").ok, false);
    assert.equal(files.read("MEMORY.md"), "- Tea for me\n");
    writeFileSync(join(dir, day), "a".repeat(64000));
    assert.throws(() => files.note("another note"), /64000/);
    assert.equal(readFileSync(join(dir, day)).length, 64000);
  });
});

test("linked profiles and daily directories cannot redirect memory reads or writes", async () => {
  await withDir("fio-profile-link-", async (dir) => {
    const root = join(dir, "memory");
    mkdirSync(root);
    writeFileSync(join(dir, "other.md"), "outside");
    symlinkSync(join(dir, "other.md"), join(root, "PROFILE.md"));
    symlinkSync(dir, join(root, "daily"));
    const files = new MemoryFiles(root, { now: () => T0, timezone: "UTC" });
    assert.throws(() => files.read("PROFILE.md"));
    assert.equal(files.search("outside"), "");
    assert.throws(() => files.note("another note"));
    assert.equal(existsSync(join(dir, "2026-12-12.md")), false);
  });
});
