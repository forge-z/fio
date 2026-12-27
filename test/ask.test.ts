import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseUpdate } from "../src/channels/telegram.js";
import type {
  Channel,
  InboundMessage,
  InlineKeyboard,
} from "../src/channels/channel.js";
import { questionCard } from "../src/reactions/ask.js";
import { startReactions } from "../src/reactions/server.js";
function mock() {
  let rows: InlineKeyboard = [];
  let live = true;
  let closed = 0;
  let resolve!: () => void;
  const shown = new Promise<void>((done) => {
    resolve = done;
  });
  const channel = {
    id: "telegram",
    telegramBotId: "8",
    showMenu: async (
      _id: string,
      text: string,
      buttons: InlineKeyboard,
      _message?: string,
      _topic?: number,
      ctx?: { silent?: boolean },
    ) => {
      assert.match(text, /Não é uma autorização/);
      assert.equal(ctx?.silent, true);
      rows = buttons;
      resolve();
      return "9";
    },
    closeMenu: async () => {
      closed++;
    },
  } as unknown as Channel;
  const card = questionCard(channel, "7", () => live);
  const args = {
    question: "Qual formato?",
    language: "pt-BR",
    choices: ["Breve", "Completo"],
    turn: card.turn,
  };
  return {
    channel,
    card,
    args,
    shown,
    revoke: () => (live = false),
    closed: () => closed,
    click: (idx: number, patch: Partial<InboundMessage> = {}) => {
      const event = parseUpdate(
        {
          callback_query: {
            from: { id: 7 },
            data: rows[idx][0].callback_data,
            id: "button",
            message: {
              date: 1,
              chat: { id: 7, type: "private" },
              message_id: 9,
              from: { id: 8, is_bot: true },
            },
          },
        },
        [7],
      );
      assert.equal(event.kind, "message");
      return { ...event.message, ...patch };
    },
  };
}
test("one silent clarification; foreign, stale or mismatched callbacks never answer", async () => {
  const f = mock();
  const signal = new AbortController().signal;
  const request = f.card.ask(f.args, signal);
  await f.shown;
  await Promise.resolve();
  for (const patch of [
    { messageId: "3" },
    { threadId: 3 },
    { channel: "whatsapp" as const },
    { chatId: "5" },
    { senderId: "2" },
    { telegramCallbackBotId: "4" },
    { callbackData: "ask:expired" },
  ])
    f.card.pick(f.click(0, patch));
  assert.equal(f.closed(), 0);
  f.card.pick(f.click(1));
  f.card.pick(f.click(0));
  assert.deepEqual(JSON.parse((await request)!), {
    status: "selected",
    authorization: false,
    choice: 2,
    label: "Completo",
  });
  assert.equal(f.closed(), 1);
  assert.equal(await f.card.ask(f.args, signal), undefined);
});
test("invalid input, expired turn and revoked access fail closed", async () => {
  const f = mock();
  const signal = new AbortController().signal;
  for (const patch of [
    { turn: "old" },
    { question: "\u202e" },
    { extra: true },
    { choices: ["A"] },
    { choices: ["A", "Ａ"] },
    { choices: ["Pular", "No"] },
    { choices: Array(6).fill("A") },
  ])
    assert.equal(await f.card.ask({ ...f.args, ...patch }, signal), undefined);
  f.revoke();
  assert.equal(await f.card.ask(f.args, signal), undefined);
});
test("timeout, skip, abort or late delivery never return a choice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const action of ["expired", "skipped", "cancelled"]) {
    const f = mock(),
      c = new AbortController();
    const p = f.card.ask(f.args, c.signal);
    if (action === "cancelled") c.abort();
    await f.shown;
    await Promise.resolve();
    if (action === "expired") t.mock.timers.tick(120000);
    f.card.pick(f.click(2));
    assert.deepEqual(JSON.parse((await p)!), {
      status: action,
      authorization: false,
    });
    assert.equal(f.closed(), 1);
  }
});
test(
  "compiled local MCP bridge: off by default; opted in response returns to same request only",
  { timeout: 10000 },
  async () => {
    for (const ask of [false, true]) {
      const bridge = await startReactions(
        ["dist/reactions/mcp-server.js"],
        ask ? { ask } : undefined,
      );
      const client = new Client({ name: "fixture", version: "1.0" });
      try {
        const { command, args, env } = bridge.spec;
        await client.connect(
          new StdioClientTransport({
            command,
            args,
            env: Object.fromEntries(env.map((x) => [x.name, x.value])),
          }),
        );
        const names = (await client.listTools()).tools.map((x) => x.name);
        assert.deepEqual(names, ask ? ["react", "ask"] : ["react"]);
        const f = mock();
        assert.equal(bridge.question(f.card), ask ? f.card.turn : undefined);
        if (!ask) continue;
        const call = client.callTool({ name: "ask", arguments: f.args });
        await f.shown;
        await Promise.resolve();
        bridge.pick(f.click(1));
        const result = await call;
        assert.match(JSON.stringify(result.content), /Completo/);
        bridge.end();
        assert.equal(
          (await client.callTool({ name: "ask", arguments: f.args })).isError,
          true,
        );
      } finally {
        await client.close();
        bridge.close();
      }
    }
  },
);
