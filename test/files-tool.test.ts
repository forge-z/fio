import { test } from "node:test";
import assert from "node:assert/strict";
import { FileTool, telegramBody, topicKey } from "../src/files/tool.js";
import { inspectConfig } from "../src/config.js";
import { Store } from "../src/store.js";

test("the file tool belongs to one active prompt and expires even while prompting", async () => {
  let now = 100;
  const tool = new FileTool("/safe", () => now);
  const input = { path: "report.zip" };
  let turn: string | undefined;
  const call = () => tool.call("send_file", { ...input, turn });
  assert.match(tool.definition.description, /\/safe/);
  assert.deepEqual(Object.keys(tool.definition.inputSchema.properties), [
    "turn",
    "path",
    "kind",
    "caption",
  ]);
  assert.equal(tool.definition.inputSchema.additionalProperties, false);
  assert.ok((await call()).isError);
  const checks: (() => boolean)[] = [];
  const send = async (args: unknown, active: () => boolean) => {
    checks.push(active);
    assert.deepEqual(args, input);
    return "52";
  };
  turn = tool.begin(send);
  assert.ok((await tool.call("other", input)).isError);
  assert.match((await call()).content[0]!.text, /52/);
  assert.equal(checks.length, 1);
  assert.ok(checks[0]!());
  tool.end();
  assert.ok((await call()).isError);
  turn = tool.begin(send);
  assert.equal(checks[0]!(), false);
  assert.ok(!(await call()).isError);
  now += 15 * 60000;
  assert.ok((await call()).isError);
  assert.equal(checks[1]!(), false);
  assert.equal(checks.length, 2);
  turn = tool.begin(async () => {
    throw new Error("unsafe detail");
  });
  const error = await call();
  assert.ok(error.isError);
  assert.doesNotMatch(JSON.stringify(error), /unsafe detail/);
});

test("topic session keys and attachment prompts are scoped and metadata only", () => {
  assert.equal(topicKey("42"), "42");
  assert.notEqual(topicKey("-42", 1), topicKey("-42", 2));
  for (const id of [-1, 0, 1.1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => topicKey("-42", id));
  const body = telegramBody({
    channel: "telegram",
    chatId: "42",
    senderId: "42",
    messageId: "9",
    text: "caption",
    image: { data: "RAW_BYTES", mimeType: "image/jpeg" },
    attachments: [
      { path: "/safe/photo.jpg", kind: "image", size: 9 },
      { path: "/safe/report.zip", kind: "document", size: 100 },
    ],
  });
  assert.match(body, /caption/);
  assert.match(body, /photo\.jpg/);
  assert.match(body, /report\.zip/);
  assert.doesNotMatch(body, /RAW_BYTES/);
});

test("configured MCP servers cannot shadow fio-files", () => {
  const config = inspectConfig(
    JSON.stringify({
      bots: [
        {
          name: "test",
          agent: { command: "fixture" },
          channel: { type: "console" },
          mcp_servers: [{ name: "fio-files", command: "fixture" }],
        },
      ],
    }),
    { env: {}, baseDir: process.cwd() },
  );
  assert.match(config.errors.flat().join(" "), /fio-files.*reserved/);
});

test("topic id survives durable text enqueue", () => {
  const store = new Store(":memory:");
  try {
    store.enqueue(
      "test",
      "-42",
      "ok",
      undefined,
      10,
      undefined,
      ["42"],
      "telegram",
      77,
    );
    assert.equal(
      store.get<{ thread_id: number }>("SELECT thread_id FROM outbox")
        ?.thread_id,
      77,
    );
  } finally {
    store.close();
  }
});

test("pending calls are serialized and never inherit the next turn", async () => {
  const tool = new FileTool("/safe");
  let finish!: (id: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  let turn: string | undefined;
  let sends = 0;
  turn = tool.begin(async () => {
    sends++;
    return pending;
  });
  const first = tool.call("send_file", { turn, path: "one" });
  const second = tool.call("send_file", { turn, path: "two" });
  await Promise.resolve();
  assert.equal(sends, 1);
  tool.end();
  turn = tool.begin(async () => {
    sends++;
    return "3";
  });
  finish("1");
  assert.ok(!(await first).isError);
  assert.ok((await second).isError);
  assert.equal(sends, 1);
});

test("disconnect permanently revokes a bridge, including future prompts", async () => {
  const tool = new FileTool("/safe");
  const send = async () => "1";
  tool.begin(send);
  tool.close();
  tool.begin(send);
  assert.ok((await tool.call("send_file", { path: "file" })).isError);
});

test("delayed requests arriving during the next grant fail closed", async () => {
  const tool = new FileTool("/safe");
  let sends = 0;
  const send = async () => String(++sends);
  const previous = tool.begin(send);
  tool.end();
  const current = tool.begin(send);
  assert.equal(
    (await tool.call("send_file", { turn: previous, path: "old" })).isError,
    true,
  );
  assert.equal((await tool.call("send_file", { path: "old" })).isError, true);
  assert.equal(
    (await tool.call("send_file", { turn: current, path: "new" })).isError,
    false,
  );
  assert.equal(sends, 1);
});
