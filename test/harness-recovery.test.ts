import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import {
  AgentPromptError,
  isQuotaExceededError,
} from "../src/agents/errors.js";
import { fakeBot, harness, prompts, withDir } from "./helpers.js";
import { fixture, other } from "./wa-fixture.js";
import { classifyTerminalOutbound } from "./smoke/terminal.js";

const failed = {
  fail: {
    code: -32003,
    message: "synthetic-diagnostic",
    data: { detail: "synthetic-payload" },
  },
};
const channel = {
  type: "telegram" as const,
  tokenEnv: "BOT_TOKEN",
  allowedUserIds: [42],
};

test("only the native quota code survives ACP prompt redaction as a signal", () => {
  const { code, message, data } = failed.fail;
  const quota = new RequestError(code, message, data);
  assert.ok(isQuotaExceededError(quota));
  const redacted = new AgentPromptError(quota);
  assert.ok(isQuotaExceededError(redacted));
  assert.doesNotMatch(JSON.stringify(redacted), /synthetic/);
  for (const error of [
    failed.fail,
    new Error("usage_limit_reached"),
    ...[429, -32004, -32000, -32800, -32603].map(
      (code) =>
        new RequestError(code, "Quota exceeded", {
          code: "usage_limit_reached",
        }),
    ),
  ]) {
    assert.equal(isQuotaExceededError(error), false);
    assert.equal(isQuotaExceededError(new AgentPromptError(error)), false);
  }
});

test("quota after a tool warns the owner without replay or disclosure; review expires", () =>
  withDir("fio-quota-", async (dir) => {
    const bot = fakeBot(
      dir,
      { channel },
      {
        FAKE_SCRIPT: JSON.stringify([
          "Partial answer",
          { tool: "Inspect" },
          failed,
        ]),
      },
    );
    const h = await harness(dir, bot);
    const send = async (text: string) => {
      await h.channel.push(text);
      await h.relay.idle();
      return h.channel.texts().at(-1)!;
    };
    try {
      const failure = await send("owner request");
      assert.match(
        failure,
        /not retried.*quota limit.*tool activity.*\/harness recovery/s,
      );
      assert.equal(classifyTerminalOutbound(failure), "turn_failed");
      assert.match(await send("/status"), /reported a quota limit/);
      const review = await send("/harness recovery");
      assert.match(review, /tool activity.*Do not resend/s);
      assert.doesNotMatch(review, /owner request|Partial answer|Inspect/);
      const errors = h.store.db.prepare("SELECT error FROM turns").all();
      assert.doesNotMatch(
        JSON.stringify([errors, h.logs, h.channel.texts()]),
        /synthetic-(diagnostic|payload)/,
      );
      h.clock.now += 15 * 60_000;
      assert.doesNotMatch(await send("/status"), /quota limit/);
      assert.match(
        await send("/harness recovery"),
        /No recent ACP quota signal/,
      );
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  }));

test("a new turn or switch clears the notice; forwarded text and topics never qualify", () =>
  withDir("fio-quota-", async (dir) => {
    const bot = fakeBot(
      dir,
      { channel },
      { FAKE_SCRIPT: JSON.stringify([failed]) },
    );
    const h = await harness(dir, bot);
    try {
      await h.channel.push("first");
      await h.channel.push("/harness recovery");
      await h.relay.idle();
      assert.match(h.channel.texts()[0]!, /Bot busy/);
      assert.doesNotMatch(h.channel.texts()[0]!, /\/model|configured accounts/);
      assert.match(h.channel.texts().at(-1)!, /quota limit/);
      await h.relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: "fwd",
        text: "forwarded",
        forwarded: true,
      });
      await h.relay.idle();
      assert.doesNotMatch(h.channel.texts().at(-1)!, /quota limit/);
      await h.channel.push("/status");
      await h.relay.idle();
      assert.doesNotMatch(h.channel.texts().at(-1)!, /quota limit/);
      await h.channel.push("another");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /quota limit/);
      await h.relay.receive({
        channel: "telegram",
        chatId: "42",
        senderId: "42",
        messageId: "topic",
        text: "/harness recovery",
        threadId: 3,
      });
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /only.*private Telegram/);
      const before = bot.agent;
      await h.relay.switchHarness({
        ...before,
        args: [...before.args, "other"],
      });
      await h.relay.switchHarness(before);
      await h.channel.push("/status");
      await h.relay.idle();
      assert.doesNotMatch(h.channel.texts().at(-1)!, /quota limit/);
      assert.equal(prompts(dir).length, 3);
    } finally {
      await h.close();
    }
  }));

test("WhatsApp review remains local and owner-only", () =>
  withDir("fio-quota-", async (dir) => {
    const f = fixture(dir, { FAKE_SCRIPT: JSON.stringify([failed]) });
    const h = await f.start();
    try {
      assert.match(await h.say("question"), /quota limit/);
      assert.match(
        await h.say("/harness recovery"),
        /Manual recovery.*quota limit/s,
      );
      assert.equal(await h.say("/harness recovery", other), "");
      assert.equal(prompts(dir).length, 1);
    } finally {
      await h.close();
    }
  }));
