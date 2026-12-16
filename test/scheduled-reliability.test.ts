import { ScheduledOutput } from "../src/schedule/agent-output.js";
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
const read = {
  ...call,
  name: "read",
  kind: "read",
  title: "PRIVATE",
  rawInput: { path: "/tmp/PRIVATE", limit: 2 },
  locations: [{ path: "/tmp/PRIVATE" }],
};
const attempts = [
  chunk("progress"),
  { ...read, status: "pending", rawInput: {} },
  { ...read, sessionUpdate: "tool_call_update", name: undefined },
  {
    ...done,
    status: "failed",
    rawOutput: { content: [{ type: "text", text: "PRIVATE" }] },
  },
  chunk("checking"),
];
const retry = { ...read, toolCallId: "b" };
const complete = {
  ...done,
  toolCallId: "b",
  rawOutput: {
    structuredContent: "PRIVATE",
    content: [{ type: "text", text: "PRIVATE" }],
  },
};
const diagnostics: Record<string, string> = {
  failed: "execution failed",
  denied: "permission denied",
  unfinished: "execution unfinished",
  "late completion after failure": "execution failed",
  "parallel unfinished": "execution unfinished",
  "MCP error": "result rejected",
  mixed: "execution failed",
  "MCP partial": "partial result",
  "MCP negative result": "result rejected",
};

for (const [name, updates, final = true] of [
  ["read retry", [...attempts, retry, complete]],
  [
    "read retry silent",
    [...attempts, retry, complete, chunk("NOTHING")],
    false,
  ],
  [
    "other read",
    [
      ...attempts,
      { ...retry, rawInput: { path: "/tmp/PRIVATE", limit: 3 } },
      complete,
    ],
  ],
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
            FAKE_AGENT_INFO: "openma-pi-acp@0.1.9",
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
        if (name === "read retry" || name === "read retry silent") {
          const silent = name === "read retry silent";
          assert.equal(run.state, silent ? "silent" : "succeeded");
          assert.equal(run.result, silent ? null : report);
          assert.deepEqual(texts, silent ? [] : [report]);
        } else if (name === "completed") {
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
          if (name === "other read") {
            assert.equal(run.error, "Scheduled read tool: execution failed.");
            assert.deepEqual(texts, [
              "Agent task #1 failed. Scheduled read tool: execution failed. Check /crons history.",
            ]);
          } else {
            const reason = diagnostics[name];
            if (reason) assert.equal(run.error, `Scheduled tool: ${reason}.`);
            assert.deepEqual(texts, [
              `Agent task #1 failed. ${reason ? `Scheduled tool: ${reason}. ` : ""}Check /crons history.`,
            ]);
          }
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

function collect(events: object[], version = "0.1.9") {
  const output = new ScheduledOutput();
  output.setAdapter({ name: "openma-pi-acp", version });
  for (const event of events)
    output.accept(event as Parameters<ScheduledOutput["accept"]>[0]);
  return output;
}
test("terminal failed allows collecting a final but not delivering it", () => {
  const out = collect([read, { ...done, status: "failed" }, chunk(report)]);
  assert.equal(out.text, report);
  assert.equal(out.canBeSilent, false);
});
test("native evidence must be complete, later and unambiguous", () => {
  const failed = { ...done, status: "failed" };
  for (const [name, events] of Object.entries({
    missing: [{ ...read, rawInput: undefined }, failed, retry, complete],
    missingIdentity: [{ ...read, name: undefined }, failed, retry, complete],
    masked: [read, retry].flatMap((c, i) => [
      {
        ...c,
        rawInput: { path: "[REDACTED]" },
        locations: [{ path: "/tmp/[REDACTED]" }],
      },
      i ? complete : failed,
    ]),
    wrongScope: [
      read,
      failed,
      { ...retry, _meta: { pi: { parentToolCallId: "x" } } },
      complete,
    ],
    differentLocation: [
      read,
      failed,
      { ...retry, locations: [{ path: "/other" }] },
      complete,
    ],
    parallel: [read, retry, failed, complete],
    reused: [read, failed, read, done, retry, complete],
    denied: [read, { ...failed, rawOutput: { denied: true } }, retry, complete],
    partial: [
      read,
      failed,
      retry,
      {
        ...complete,
        rawOutput: {
          ...complete.rawOutput,
          details: { truncation: { truncated: true } },
        },
      },
    ],
    pending: [read, failed, retry, complete, { ...call, toolCallId: "c" }],
    write: [{ ...read, kind: "edit" }, failed, retry, complete],
    otherFailure: [
      read,
      failed,
      retry,
      complete,
      { ...call, toolCallId: "c" },
      { ...failed, toolCallId: "c" },
    ],
    unknownInput: [
      read,
      failed,
      { ...retry, rawInput: { ...read.rawInput, scope: "other" } },
      complete,
    ],
    emptySuccess: [
      read,
      failed,
      retry,
      { ...complete, rawOutput: { content: [null] } },
    ],
    redactedResult: [
      read,
      failed,
      retry,
      { ...complete, rawOutput: { ...complete.rawOutput, redacted: true } },
    ],
  }))
    assert.equal(collect(events).canBeSilent, false, name);
  assert.equal(
    collect([read, failed, retry, complete], "unknown").canBeSilent,
    false,
  );
});

test("duplicate initial IDs cannot share one completion", () => {
  assert.equal(collect([read, read, done]).canBeSilent, false);
});

test("native text content can complete a retry without optional structuredContent", () => {
  const output = collect([
    ...attempts,
    retry,
    { ...complete, rawOutput: { content: complete.rawOutput.content } },
  ]);
  assert.equal(output.canBeSilent, true);
});
