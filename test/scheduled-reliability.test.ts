import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { TelegramChannel } from "../src/channels/telegram.js";
import { Relay } from "../src/relay.js";
import { createSchedule } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { fakeBot, prompts, T0, withDir } from "./helpers.js";

const call = {
  sessionUpdate: "tool_call",
  toolCallId: "a",
  title: "Synthetic action",
  status: "in_progress",
};
const done = {
  sessionUpdate: "tool_call_update",
  toolCallId: "a",
  status: "completed",
};
const report = "Everything was sent.";
const chunk = (text: string, messageId?: string) => ({
  messageId,
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const failure = "Agent task #1 failed. Check /crons history.";

for (const [name, updates, final = true] of [
  ["failed", [call, { ...done, status: "failed" }]],
  ["denied", []],
  ["unfinished", [call]],
  ["missing access", []],
  [
    "late completion after failure",
    [call, { ...done, status: "failed" }, done],
  ],
  ["parallel unfinished", [call, { ...call, toolCallId: "b" }, done]],
  ["MCP error", [call, { ...done, rawOutput: { isError: true } }]],
  [
    "mixed",
    [
      call,
      { ...call, toolCallId: "b" },
      { ...done, status: "failed" },
      { ...done, toolCallId: "b" },
    ],
  ],
  [
    "MCP partial",
    [call, { ...done, rawOutput: { structuredContent: { partial: true } } }],
  ],
  [
    "MCP negative result",
    [call, { ...done, rawOutput: { structuredContent: { success: false } } }],
  ],
  [
    "pending update without initial call",
    [chunk(report), { ...done, status: "pending" }, done],
    false,
  ],
  [
    "split claim",
    [call, chunk("I cannot confirm that ", "m"), done, chunk(report, "m")],
    false,
  ],
  [
    "split marker",
    [call, chunk("Do not reply with ", "m"), done, chunk("NOTHING", "m")],
    false,
  ],
  [
    "split before call",
    [chunk("I cannot confirm that ", "m"), call, done, chunk(report, "m")],
    false,
  ],
  ["premature report", [call, chunk(report), done], false],
  ["premature silence", [call, chunk("NOTHING"), done], false],
  [
    "overlapping calls with premature report",
    [
      call,
      { ...call, toolCallId: "b" },
      done,
      chunk(report),
      { ...done, toolCallId: "b" },
    ],
    false,
  ],
  [
    "completed",
    [
      call,
      chunk("Checking…", "p"),
      done,
      chunk("More progress", "p"),
      chunk(report, "final"),
    ],
    false,
  ],
] as const satisfies readonly (readonly [
  string,
  readonly object[],
  boolean?,
])[])
  test("scheduled affirmative report after " + name, () =>
    withDir("fio-reliable-", async (dir) => {
      const file = join(dir, "runs.sqlite");
      const store = new Store(file);
      const texts: string[] = [];
      const channel = new TelegramChannel({
        botName: "test",
        token: "123:synthetic",
        allowedUserIds: [42],
        store,
        autoPoll: false,
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/setMyCommands"))
            return Response.json({ ok: true, result: true });
          assert.match(String(url), /\/sendMessage$/);
          texts.push(JSON.parse(String(init?.body)).text);
          return Response.json({ ok: true, result: { message_id: 1 } });
        },
      });
      const relay = new Relay({
        bot: fakeBot(
          dir,
          name === "missing access"
            ? {
                mcpServers: [
                  {
                    name: "synthetic",
                    command: "unused",
                    args: [],
                    env: { KEY: "${MISSING}" },
                  },
                ],
              }
            : {},
          {
            FAKE_PROBE_PERMISSION: name === "denied" ? "1" : "",
            FAKE_UPDATES: JSON.stringify([
              ...updates,
              ...(final ? [chunk(report)] : []),
            ]),
          },
        ),
        store,
        channel,
        env: {},
        now: () => T0 + 60000,
      });
      try {
        await relay.start();
        createSchedule(
          store,
          { bot: "test", chat_id: "42", timezone: "UTC" },
          "Synthetic task",
          { afterMinutes: 1 },
          T0,
          {},
        );
        await relay.tick();
        await relay.idle();
      } finally {
        await relay.stop();
        store.close();
      }
      const reopened = new Store(file);
      try {
        const run = reopened.get<{
          state: string;
          result: string | null;
          error: string | null;
        }>("SELECT state,result,error FROM agent_runs")!;
        if (name === "completed") {
          assert.equal(run.state, "succeeded");
          assert.match(run.result!, /agent report.*unverified/i);
          assert.equal(
            run.result,
            "Agent report (external effects unverified)\n\n" + report,
          );
          assert.deepEqual(texts, [run.result]);
        } else {
          assert.equal(run.state, "failed");
          assert.equal(run.result, null);
          assert.ok(run.error);
          assert.deepEqual(texts, [failure]);
        }
        assert.deepEqual(
          reopened
            .all<{ text: string }>(
              "SELECT text FROM outbox WHERE agent_run_id=1 AND state='sent'",
            )
            .map((row) => row.text),
          texts,
        );
        assert.equal(prompts(dir).length, 1);
      } finally {
        reopened.close();
      }
    }),
  );
