import assert from "node:assert/strict";
import { test } from "node:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  MEMORY_LIMIT,
  MemoryFiles,
  READ_LIMIT,
  SEARCH_OUTPUT_CAP,
} from "../src/memory/files.js";
import {
  TSX,
  fakeBot,
  harness,
  promptText,
  prompts,
  readAgentLog,
  withDir,
} from "./helpers.js";

const NOON = Date.UTC(2026, 11, 12, 12, 0, 0);

function seed(dir: string) {
  mkdirSync(join(dir, "daily"), { recursive: true });
  mkdirSync(join(dir, "handoff"), { recursive: true });
  writeFileSync(
    join(dir, "MEMORY.md"),
    "- Ana prefers tea over coffee\n- Project fio uses ACP agents\n",
  );
  writeFileSync(
    join(dir, "daily", "2026-12-10.md"),
    "- 09:00 talked about coffee beans\n- 10:00 tea and coffee tasting with Ana\n",
  );
  writeFileSync(
    join(dir, "handoff", "2026-12-11T10-00-00Z.md"),
    "User is migrating the bot to fio.\n",
  );
}

function seedHistory(dir: string) {
  mkdirSync(join(dir, "daily"), { recursive: true });
  for (let year = 1900; year < 1980; year++)
    writeFileSync(
      join(dir, "daily", `${year}-01-01.md`),
      year === 1900 ? "archivedneedle" : "",
    );
  writeFileSync(
    join(dir, "daily", "1980-01-01.md"),
    "recentneedle\n" + " ".repeat(READ_LIMIT) + "beyondlimit",
  );
}

test("memory_search ranks lines matching more query terms first", async () => {
  await withDir("fio-mem-search-", async (dir) => {
    seed(dir);
    const files = new MemoryFiles(dir, {
      now: () => NOON,
      timezone: "UTC",
      handoffTtlHours: 48,
    });
    const hits = files.searchHits("Ana coffee tea", 10);
    assert.deepEqual(
      hits.map((hit) => `${hit.path}:${hit.line}`),
      ["MEMORY.md:1", "daily/2026-12-10.md:2", "daily/2026-12-10.md:1"],
    );
    assert.equal(files.searchHits("fio", 10)[0]!.path, "MEMORY.md");
    assert.equal(
      files.searchHits("migrating", 10)[0]!.path.startsWith("handoff/"),
      true,
    );
    assert.deepEqual(files.searchHits("zebra", 10), []);
    assert.equal(files.searchHits("coffee", 1).length, 1, "limit applies");
    const output = files.search("coffee");
    assert.match(output, /^MEMORY\.md:1: - Ana prefers tea over coffee$/m);
  });
});

test("memory_search output is capped", async () => {
  await withDir("fio-mem-cap-", async (dir) => {
    mkdirSync(join(dir, "daily"), { recursive: true });
    const long = Array.from(
      { length: 200 },
      (_, n) => `- note ${n} about widgets ${"x".repeat(300)}`,
    ).join("\n");
    writeFileSync(join(dir, "daily", "2026-12-01.md"), long);
    const files = new MemoryFiles(dir, { now: () => NOON, timezone: "UTC" });
    const output = files.search("widgets", 50);
    assert.ok(output.length <= SEARCH_OUTPUT_CAP, `${output.length}`);
    const lines = output.trim().split("\n");
    assert.ok(lines.length <= 20, "at most 20 hits");
    assert.ok(lines.every((line) => line.length <= 400));
  });
});

test("memory search uses local BM25 and indexes current note contents with no stale hits", async () => {
  await withDir("fio-mem-bm25-", async (dir) => {
    const files = new MemoryFiles(dir, { now: () => NOON, timezone: "UTC" });
    writeFileSync(
      join(dir, "MEMORY.md"),
      "Café café " + "filler ".repeat(70) + "\n\nCafé\n",
    );
    assert.match(
      await files.searchAsync('"CAFE" * ('),
      /^MEMORY\.md:3: Café\n/,
    );
    assert.equal(files.searchHits("caf", 1)[0]?.line, 3);
    assert.ok(files.update("Café café", "espresso").ok);
    assert.match(
      await files.searchAsync("espresso"),
      /^MEMORY\.md:1: espresso/,
    );
    assert.equal(await files.searchAsync("cafe"), "MEMORY.md:3: Café");
    const daily = files.note("Freshly milled beans");
    assert.ok((await files.searchAsync("milled")).startsWith(`${daily}:1:`));
    unlinkSync(join(dir, daily));
    unlinkSync(join(dir, "MEMORY.md"));
    assert.equal(await files.searchAsync("milled espresso cafe"), "");
  });
});

test("memory search keeps word-prefix results on SQLite builds without FTS5", async (t) => {
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql.includes("USING fts5")) throw new Error("no such module: fts5");
      return exec.call(this, sql);
    },
  );
  await withDir("fio-mem-no-fts5-", async (dir) => {
    writeFileSync(join(dir, "MEMORY.md"), "Local indexing");
    assert.equal(
      await new MemoryFiles(dir).searchAsync("index"),
      "MEMORY.md:1: Local indexing",
    );
  });
});

test("async memory search bounds reads and keeps the newest notes and scoped handoffs", async () => {
  await withDir("fio-mem-async-", async (dir) => {
    seedHistory(dir);
    const files = new MemoryFiles(dir, { handoffScope: "topic-a" });
    const own = files.saveHandoff("scopedneedle");
    new MemoryFiles(dir, { handoffScope: "topic-b" }).saveHandoff(
      "scopedneedle otherneedle",
    );
    writeFileSync(join(dir, "MEMORY.md"), "recentneedle");
    writeFileSync(join(dir, "PROFILE.md"), "recentneedle");
    assert.deepEqual((await files.searchAsync("recentneedle")).split("\n"), [
      "MEMORY.md:1: recentneedle",
      "PROFILE.md:1: recentneedle",
      "daily/1980-01-01.md:1: recentneedle",
    ]);
    assert.equal(await files.searchAsync("archivedneedle beyondlimit"), "");
    assert.equal(
      await files.searchAsync("scopedneedle"),
      `${own}:1: scopedneedle`,
    );
    assert.equal(await files.searchAsync("otherneedle"), "");
    assert.equal(await files.searchAsync("!?"), "");
  });
});

test("async memory search refuses links and skips undecodable files", async () => {
  await withDir("fio-mem-async-links-", async (dir) => {
    const root = join(dir, "memory");
    mkdirSync(root);
    mkdirSync(join(dir, "outside"));
    const outside = join(dir, "outside", "2026-12-12.md");
    writeFileSync(outside, "hiddenneedle");
    const hardlinked = join(dir, "hardlinked.md");
    writeFileSync(hardlinked, "hiddenneedle");
    linkSync(hardlinked, join(root, "PROFILE.md"));
    symlinkSync(outside, join(root, "MEMORY.md"));
    symlinkSync(join(dir, "outside"), join(root, "daily"));
    const files = new MemoryFiles(root);
    const handoff = files.saveHandoff("hiddenneedle");
    writeFileSync(join(root, handoff), Buffer.from([0xff]));
    assert.equal(await files.searchAsync("hiddenneedle"), "");
    const alias = join(dir, "alias");
    symlinkSync(root, alias);
    await assert.rejects(
      new MemoryFiles(alias).searchAsync("hiddenneedle"),
      /Unsafe memory directory/,
    );
  });
});

test("memory_update refuses a MEMORY.md over 8000 bytes and keeps the file", async () => {
  await withDir("fio-mem-update-", async (dir) => {
    seed(dir);
    const files = new MemoryFiles(dir, { now: () => NOON, timezone: "UTC" });
    const ok = files.update("tea over coffee", "green tea over coffee");
    assert.equal(ok.ok, true);
    assert.match(
      readFileSync(join(dir, "MEMORY.md"), "utf8"),
      /Ana prefers green tea over coffee/,
    );
    const before = readFileSync(join(dir, "MEMORY.md"), "utf8");
    const big = "é".repeat(MEMORY_LIMIT / 2);
    const refused = files.update("", big);
    assert.equal(refused.ok, false);
    assert.match(
      refused.ok ? "" : refused.error,
      /would be \d+ bytes; the limit is 8000/,
    );
    assert.equal(readFileSync(join(dir, "MEMORY.md"), "utf8"), before);
    const missing = files.update("not in the file", "x");
    assert.equal(missing.ok, false);
    // Exactly at the limit is accepted (pi-bot: `> limit` is refused).
    const exact = new MemoryFiles(join(dir, "exact"), {
      now: () => NOON,
      timezone: "UTC",
    });
    assert.equal(exact.update("", "a".repeat(MEMORY_LIMIT - 1)).ok, true);
    assert.equal(
      Buffer.byteLength(readFileSync(join(dir, "exact", "MEMORY.md"))),
      MEMORY_LIMIT,
    );
    assert.equal(exact.update("", "b").ok, false);
  });
});

test("memory_note appends to today's daily file; memory_read stays inside the dir", async () => {
  await withDir("fio-mem-note-", async (dir) => {
    const files = new MemoryFiles(dir, {
      now: () => NOON,
      timezone: "America/Sao_Paulo",
    });
    assert.equal(files.note("bought milk"), "daily/2026-12-12.md");
    files.note("second\nline");
    assert.equal(
      readFileSync(join(dir, "daily", "2026-12-12.md"), "utf8"),
      "- 09:00 bought milk\n- 09:00 second line\n",
    );
    assert.match(files.read("daily/2026-12-12.md"), /bought milk/);
    assert.throws(() => files.read("../secret.md"), /inside the memory/);
    assert.throws(() => files.read("/etc/passwd"), /inside the memory/);
    assert.throws(() => files.read("daily/x.txt"), /Markdown/);
    assert.throws(() => files.note("  "), /empty/);
  });
});

test("handoff summaries are saved under handoff/ with a UTC timestamp", async () => {
  await withDir("fio-mem-handoff-", async (dir) => {
    let now = NOON;
    const files = new MemoryFiles(dir, { now: () => now, timezone: "UTC" });
    const first = files.saveHandoff("first summary");
    now += 60_000;
    const second = files.saveHandoff("second summary\n");
    assert.equal(first, "handoff/2026-12-12T12-00-00Z.md");
    assert.equal(second, "handoff/2026-12-12T12-01-00Z.md");
    assert.equal(readFileSync(join(dir, second), "utf8"), "second summary\n");
    assert.equal(
      files.saveHandoff("same second"),
      "handoff/2026-12-12T12-01-00Z-2.md",
    );
    assert.equal(
      files.searchHits("summary", 5)[0]!.path,
      second,
      "newest handoff ranks first",
    );
  });
});

test("the fio-memory MCP server works over stdio", async () => {
  await withDir("fio-mem-mcp-", async (dir) => {
    seed(dir);
    seedHistory(dir);
    const server = fileURLToPath(
      new URL("../src/memory/mcp-server.ts", import.meta.url),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", TSX, server, "--dir", dir],
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [
        "memory_note",
        "memory_read",
        "memory_search",
        "memory_update",
      ]);
      for (const tool of tools)
        assert.ok((tool.description ?? "").length < 200, tool.name);
      const text = (result: Awaited<ReturnType<typeof client.callTool>>) =>
        (result.content as Array<{ type: string; text: string }>)[0]!.text;
      const found = await client.callTool({
        name: "memory_search",
        arguments: { query: "tea Ana", limit: 2 },
      });
      assert.match(text(found), /MEMORY\.md:1: - Ana prefers tea/);
      const bounded = await client.callTool({
        name: "memory_search",
        arguments: { query: "recentneedle archivedneedle beyondlimit" },
      });
      assert.equal(text(bounded), "daily/1980-01-01.md:1: recentneedle");
      const noted = await client.callTool({
        name: "memory_note",
        arguments: { text: "from mcp" },
      });
      assert.match(text(noted), /^Noted in daily\/\d{4}-\d{2}-\d{2}\.md/);
      const refused = await client.callTool({
        name: "memory_update",
        arguments: { old: "", new: "x".repeat(9000) },
      });
      assert.equal(refused.isError, true);
      assert.match(text(refused), /limit is 8000/);
      const read = await client.callTool({
        name: "memory_read",
        arguments: { path: "MEMORY.md" },
      });
      assert.match(text(read), /Project fio uses ACP agents/);
      const bad = await client.callTool({
        name: "memory_read",
        arguments: { path: "../../etc/passwd" },
      });
      assert.equal(bad.isError, true);
    } finally {
      await client.close();
    }
  });
});

test("/forget removes only the requesting chat's matching handoffs from SQLite and live MCP", async () => {
  await withDir("fio-mem-forget-handoff-", async (dir) => {
    const bot = fakeBot(dir);
    const now = Date.now();
    const h = await harness(dir, bot, { clock: { now } });
    const files = (handoffScope?: string) =>
      new MemoryFiles(bot.memoryDir, { handoffScope, now: () => now });
    const owner = files("42");
    const other = files("100");
    function save(chat: string, memory: MemoryFiles, text: string) {
      const path = memory.saveHandoff(text);
      h.store.saveHandoff(bot.name, chat, "old", path, text, now);
      return path;
    }
    const clients: Client[] = [];
    try {
      await h.channel.push("hello");
      await h.relay.idle();
      await h.channel.push("/new");
      await h.relay.idle();
      const rotated = h.store.latestHandoff(bot.name, "42", 0)!;
      assert.match(owner.read(rotated.path), /user likes tests/);
      const matched = save("42", owner, "Projeto: migração Metalpar");
      const legacy = save("42", files(), "Metalpar legacy migração");
      const missing = save("42", owner, "Metalpar migração missing");
      unlinkSync(join(bot.memoryDir, missing));
      const kept = save("42", owner, "Metalpar planning");
      const foreign = save("100", other, "Metalpar migração");
      const topic = save(
        "-100:topic:3",
        files("-100:topic:3"),
        "Topic private",
      );
      await h.channel.push("hello", "100");
      await h.relay.idle();

      for (const entry of readAgentLog(dir).filter(
        (line) => line.method === "session/new",
      )) {
        const servers = entry.params.mcpServers as Array<{
          name: string;
          command: string;
          args: string[];
        }>;
        const spec = servers.find((server) => server.name === "fio-memory")!;
        const client = new Client({ name: "handoff-test", version: "1.0.0" });
        clients.push(client);
        await client.connect(
          new StdioClientTransport({ ...spec, stderr: "pipe" }),
        );
      }
      assert.equal(clients.length, 2);
      const [mine, theirs] = clients;
      const search = async (client: Client, query: string) => {
        const result = await client.callTool({
          name: "memory_search",
          arguments: { query },
        });
        return (result.content as Array<{ text: string }>)[0]!.text;
      };
      const read = (client: Client, path: string) =>
        client.callTool({ name: "memory_read", arguments: { path } });
      assert.ok(owner.search("migração").includes(matched));
      assert.equal(owner.search("legacy"), "");
      assert.ok((await search(mine!, "migração")).includes(matched));
      assert.ok(!(await search(mine!, "migração")).includes(foreign));
      assert.ok((await search(theirs!, "migração")).includes(foreign));
      assert.equal((await read(theirs!, matched)).isError, true);
      assert.equal((await read(mine!, legacy)).isError, true);
      assert.equal((await read(mine!, topic)).isError, true);

      await h.channel.push("/forget metalpar MIGRACAO");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /Removed 3 handoff summaries/);
      assert.equal(h.store.latestHandoff(bot.name, "42", 0)?.path, kept);
      assert.deepEqual(
        h.store
          .all<{ path: string }>(
            "SELECT path FROM handoffs WHERE bot=? AND chat_id=? ORDER BY id",
            bot.name,
            "42",
          )
          .map((row) => row.path),
        [rotated.path, kept],
      );
      assert.equal(existsSync(join(bot.memoryDir, matched)), false);
      assert.equal(existsSync(join(bot.memoryDir, legacy)), false);
      assert.equal(owner.search("migração"), "");
      assert.equal(await search(mine!, "migração"), "No matches.");
      assert.equal((await read(mine!, matched)).isError, true);

      await h.channel.push("/memory off");
      await h.relay.idle();
      await h.channel.push("/forget all");
      await h.relay.idle();
      assert.equal(h.store.latestHandoff(bot.name, "42", 0), undefined);
      assert.match(h.channel.texts().at(-1)!, /Removed 2 handoff summaries/);
      assert.equal(owner.search("tests Metalpar"), "");
      assert.equal(await search(mine!, "tests Metalpar"), "No matches.");
      for (const path of [kept, rotated.path]) {
        assert.equal(existsSync(join(bot.memoryDir, path)), false);
        assert.equal((await read(mine!, path)).isError, true);
      }
      assert.equal(h.store.latestHandoff(bot.name, "100", 0)?.path, foreign);
      assert.ok((await search(theirs!, "migração")).includes(foreign));
      assert.equal(
        h.store.latestHandoff(bot.name, "-100:topic:3", 0)?.path,
        topic,
      );
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await h.close();
    }
  });
});

test("handoff vencido não entra na sessão nem na busca e /forget apaga a cópia", async () => {
  await withDir("fio-mem-validade-", async (dir) => {
    const bot = fakeBot(dir, { handoffTtlHours: 1 });
    const h = await harness(dir, bot);
    try {
      const summary = "A migração do catálogo ainda precisa de revisão.";
      const files = new MemoryFiles(bot.memoryDir, {
        now: () => h.clock.now,
        handoffScope: "42",
        handoffTtlHours: bot.handoffTtlHours,
      });
      const path = files.saveHandoff(summary);
      h.store.saveHandoff(
        bot.name,
        "42",
        "anterior",
        path,
        summary,
        h.clock.now,
      );
      h.clock.now += 3_599_999;
      assert.match(files.read(path), /migração/);
      assert.match(await files.searchAsync("migração"), /catálogo/);
      h.clock.now++;
      assert.throws(() => files.read(path), /No such memory file/);
      assert.equal(files.search("migração"), "");
      assert.equal(await files.searchAsync("migração"), "");
      await h.channel.push("Vamos continuar?", "42");
      await h.relay.idle();
      assert.doesNotMatch(promptText(prompts(dir).at(-1)!), /migração/);
      assert.equal(h.store.latestHandoff(bot.name, "42", 0)?.path, path);
      assert.ok(existsSync(join(bot.memoryDir, path)));
      await h.channel.push("/forget migração", "42");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /Removed 1 handoff summaries/);
      assert.equal(h.store.latestHandoff(bot.name, "42", 0), undefined);
      assert.ok(!existsSync(join(bot.memoryDir, path)));
    } finally {
      await h.close();
    }
  });
});
