import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import {
  AgentPromptError,
  isEmptyResponseError,
  isQuotaExceededError,
} from "../src/agents/errors.js";
import {
  applyChoices,
  ChoiceError,
  SessionSetupError,
} from "../src/agents/options.js";
import { HANDOFF_PROMPT } from "../src/relay.js";
import { Store } from "../src/store.js";
import {
  fakeBot,
  harness,
  prompts,
  promptText,
  readAgentLog,
  withDir,
} from "./helpers.js";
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

test("quota takes precedence over the reaction-only empty response exception", () => {
  for (const code of [-32003, -32603]) {
    const error = new RequestError(code, "Empty response", {
      "cognition.ai/errorKind": "empty_response",
    });
    for (const failure of [error, new AgentPromptError(error)])
      assert.equal(isEmptyResponseError(failure), code !== -32003);
  }
});

test("quota while applying a saved model is not a discardable choice mismatch", async () => {
  const model = {
    id: "model",
    name: "Model",
    type: "select" as const,
    currentValue: "a",
    options: ["a", "b"].map((value) => ({ value, name: value })),
  };
  await assert.rejects(
    applyChoices([model], { model: "b" }, async () => {
      throw new RequestError(-32003, failed.fail.message);
    }),
    (error) => {
      assert.ok(error instanceof SessionSetupError);
      // Switch validation can clear restored defaults on ChoiceError.
      assert.ok(!(error instanceof ChoiceError));
      assert.doesNotMatch(error.message, /synthetic/);
      return true;
    },
  );
});

for (const phase of [
  "initialize",
  "session/new",
  "session/load",
  "session/set_config_option",
])
  test(`quota at ${phase} stops setup without a fresh prompt or provider diagnostics`, () =>
    withDir("fio-quota-", async (dir) => {
      // No scheduling grant or MCP secrets: failure must still be terminal.
      const store = new Store(":memory:");
      const bot = fakeBot(
        dir,
        { channel },
        { FAKE_QUOTA_ON: phase, FAKE_OPTIONS: "full" },
      );
      const h = await harness(dir, bot, { store });
      try {
        if (phase === "session/load")
          store.startSession(bot.name, "42", "original", h.clock.now);
        if (phase === "session/set_config_option")
          store.savePreferences(bot.name, "42", {
            model: "deep",
            effort: "high",
          });
        await h.channel.push("owner request");
        await h.relay.idle();
        const calls = readAgentLog(dir).map((line) => line.method);
        assert.equal(calls.at(-1), phase);
        assert.equal(calls.filter((method) => method === phase).length, 1);
        assert.equal(prompts(dir).length, 0);
        if (phase === "session/set_config_option")
          assert.deepEqual(store.preferences(bot.name, "42"), {
            model: "deep",
            effort: "high",
          });
        else
          assert.equal(
            store.activeSession(bot.name, "42")?.session_id,
            phase === "session/load" ? "original" : undefined,
          );
        const failure = h.channel.texts().at(-1)!;
        assert.match(
          failure,
          /not retried.*quota limit during setup.*\/harness recovery/s,
        );
        assert.doesNotMatch(failure, /\/model reset|on the last turn/);
        assert.equal(classifyTerminalOutbound(failure), "turn_failed");
        await h.channel.push("/harness recovery");
        await h.relay.idle();
        assert.match(h.channel.texts().at(-1)!, /No recent ACP quota signal/);
        assert.equal(readAgentLog(dir).length, calls.length);
        assert.doesNotMatch(
          JSON.stringify([
            store.all("SELECT error FROM turns"),
            h.logs,
            h.channel.texts(),
          ]),
          /synthetic-(diagnostic|payload)/,
        );
      } finally {
        await h.close();
        store.close();
      }
    }));

test("quota while restoring the model for /thinking does not suggest resetting the session", () =>
  withDir("fio-quota-", async (dir) => {
    const bot = fakeBot(
      dir,
      { channel },
      {
        FAKE_QUOTA_ON: "session/set_config_option",
        FAKE_OPTIONS: "full",
      },
    );
    const h = await harness(dir, bot);
    try {
      const saved = { model: "deep", effort: "low" };
      h.store.savePreferences(bot.name, "42", saved);
      await h.channel.push("/thinking high");
      await h.relay.idle();
      const failure = h.channel.texts().at(-1)!;
      assert.match(failure, /Could not configure effort/);
      assert.doesNotMatch(failure, /synthetic|\/model reset/);
      assert.deepEqual(h.store.preferences(bot.name, "42"), saved);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

test("setup quota never exposes diagnostics or the owner advisory in a shared bot", () =>
  withDir("fio-quota-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_QUOTA_ON: "session/new" });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("shared request");
      await h.relay.idle();
      const failure = h.channel.texts().at(-1)!;
      assert.match(failure, /not retried/);
      assert.doesNotMatch(failure, /quota|synthetic|\/harness recovery/);
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

for (const manual of [false, true])
  test(`quota in ${manual ? "/new" : "automatic"} handoff keeps the binding and does not continue without context`, () =>
    withDir("fio-quota-", async (dir) => {
      const bot = fakeBot(dir, { channel }, { FAKE_QUOTA_ON: "handoff" });
      const h = await harness(dir, bot);
      try {
        await h.channel.push("first");
        await h.relay.idle();
        const before = h.store.activeSession(bot.name, "42")!;
        if (!manual) h.clock.now += 7 * 3_600_000;
        await h.channel.push(
          manual ? "/new" : "continue with previous context",
        );
        await h.relay.idle();
        assert.equal(prompts(dir).length, 2);
        assert.equal(promptText(prompts(dir)[1]), HANDOFF_PROMPT);
        assert.equal(
          readAgentLog(dir).filter((line) => line.method === "session/new")
            .length,
          1,
        );
        assert.equal(h.store.activeSession(bot.name, "42")?.id, before.id);
        assert.equal(h.store.latestHandoff(bot.name, "42", 0), undefined);
        const failure = h.channel.texts().at(-1)!;
        assert.match(failure, /kept the current session/);
        if (manual) assert.doesNotMatch(failure, /quota limit/);
        else assert.match(failure, /quota limit during setup/);
        const rows = h.store.all<{ error: string }>(
          "SELECT error FROM turns WHERE kind='handoff'",
        );
        assert.equal(rows.length, 1);
        assert.ok(rows[0].error);
        assert.doesNotMatch(
          JSON.stringify([rows, h.logs, h.channel.texts()]),
          /synthetic-(diagnostic|payload)/,
        );
      } finally {
        await h.close();
      }
    }));

test("a /new queued during a turn cannot repeat a quota-refused handoff", () =>
  withDir("fio-quota-", async (dir) => {
    const gate = join(dir, "release");
    const bot = fakeBot(
      dir,
      { channel },
      {
        FAKE_QUOTA_ON: "handoff",
        FAKE_SCRIPT: JSON.stringify([
          "Holding",
          { tool: "Wait" },
          { waitFor: gate },
          "Finished",
        ]),
      },
    );
    const h = await harness(dir, bot);
    try {
      await h.channel.push("first");
      await h.channel.waitFor(/Holding/);
      await h.channel.push("/new");
      await h.channel.push("next");
      writeFileSync(gate, "");
      await h.relay.idle();
      const sent = prompts(dir);
      assert.equal(sent.length, 2);
      assert.equal(promptText(sent[1]), HANDOFF_PROMPT);
      assert.match(h.channel.texts().at(-1)!, /quota limit during setup/);
    } finally {
      writeFileSync(gate, "");
      await h.close();
    }
  }));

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
