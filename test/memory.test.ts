import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  MEMORY_LIMIT,
  MemoryFiles,
  SEARCH_OUTPUT_CAP,
} from "../src/memory/files.js";
import { TSX, withDir } from "./helpers.js";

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

test("memory_search ranks lines matching more query terms first", async () => {
  await withDir("fio-mem-search-", async (dir) => {
    seed(dir);
    const files = new MemoryFiles(dir, { now: () => NOON, timezone: "UTC" });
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
