import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { digest } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { withDir } from "./helpers.js";

test("schedule_agent_create accepts only scoped inference requests during the grant", async () => {
  await withDir("fio-smart-mcp-", async (dir) => {
    const store = new Store(join(dir, "state.db"));
    const client = new Client({ name: "fake-model", version: "1" });
    const key = "test-grant";
    try {
      store.run(
        "INSERT INTO schedule_grants(digest,bot,chat_id,timezone) VALUES (?, 'alpha','42','UTC')",
        digest(key),
      );
      await client.connect(
        new StdioClientTransport({
          command: "/usr/bin/env",
          args: [
            "-i",
            process.execPath,
            "--import",
            import.meta.resolve("tsx"),
            "src/schedule/mcp-server.ts",
            store.file,
            key,
          ],
          stderr: "inherit",
        }),
      );
      const name = "schedule_agent_create";
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === name);
      assert.match(tool?.description ?? "", /explicit/i);
      const schema = tool?.inputSchema;
      assert.ok(schema);
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, ["prompt"]);
      assert.deepEqual(Object.keys(schema.properties!).sort(), [
        "afterMinutes",
        "cron",
        "effort",
        "model",
        "prompt",
        "timezone",
      ]);
      const create = (args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args });
      const once = { prompt: "Summarize synthetic notes", afterMinutes: 10 };
      for (const extra of [
        { bot: "beta" },
        { chat_id: "43" },
        { text: "literal" },
        { command: "run" },
        { model: 42 },
        { effort: true },
        { timezone: "UTC" },
        { cron: "0 9 * * *" },
        { prompt: " " },
      ]) {
        assert.ok((await create({ ...once, ...extra })).isError);
      }
      assert.match(JSON.stringify(await create(once)), /Scheduled #1/);
      assert.match(
        JSON.stringify(
          await create({
            prompt: "Draft a daily summary",
            cron: "0 9 * * *",
            timezone: "UTC",
            model: "fake",
            effort: "low",
          }),
        ),
        /Scheduled #2/,
      );
      store.run("DELETE FROM schedule_grants WHERE digest=?", digest(key));
      assert.ok((await create(once)).isError);
      assert.equal(store.all("SELECT * FROM schedules").length, 2);
      assert.equal(
        store.all("SELECT * FROM schedules WHERE bot='alpha' AND chat_id='42'")
          .length,
        2,
      );
    } finally {
      await client.close();
      store.close();
    }
  });
});
