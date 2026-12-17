import assert from "node:assert/strict";
import { test } from "node:test";
import { whatsappCronCommand } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { prompts, promptText, withDir } from "./helpers.js";
import { fixture, owner } from "./wa-fixture.js";

test("the WhatsApp owner's next prompt gets the delivered Smart Cron, not a literal reminder", () =>
  withDir("wa-cron-context-", async (dir) => {
    const report = "Elena asked us to send the amended contract.";
    const f = fixture(dir, { FAKE_SCRIPT: JSON.stringify([report]) });
    const h = await f.start();
    try {
      await h.say("/crons once 1 Literal reminder");
      await h.say("/crons agent once 1 Check for contract changes");
      f.advance();
      await h.relay.tick();
      await h.relay.idle();
      assert.ok(f.texts.includes(report));
      assert.ok(f.texts.includes("Literal reminder"));
      await h.say("Send it");
      const prompt = promptText(prompts(dir).at(-1)!);
      assert.ok(prompt.includes("Smart Cron #2"));
      assert.ok(prompt.includes(report));
      assert.ok(!prompt.includes("Literal reminder"));
    } finally {
      await h.close();
    }
  }));

for (const command of ["/crons", "/crons list"]) {
  for (const populated of [false, true]) {
    test(`official WA ${command} sends only the ${populated ? "compact list" : "empty state"}`, () =>
      withDir("wa-crons-", async (dir) => {
        const f = fixture(dir);
        f.bot.timezone = "America/Sao_Paulo";
        const h = await f.start();
        try {
          if (populated) {
            await h.say("/crons once 10 Buy\n  milk");
            await h.say(
              "/crons agent cron Asia/Tokyo 0 9 * * * | " +
                "a".repeat(59) +
                "😀more",
            );
            await h.say("/crons pause 2");
            h.store.run(
              "UPDATE schedules SET next_run=?",
              Date.parse("2099-01-02T00:00:00Z"),
            );
          }
          const before = f.texts.length;
          await h.say(command);
          assert.deepEqual(f.texts.slice(before), [
            populated
              ? `#1 Buy milk\nNext: 01 Jan 2099, 21:00 (America/Sao_Paulo)\n\n#2 Agent · ${"a".repeat(59)}😀…\nPaused · 02 Jan 2099, 09:00 (Asia/Tokyo)`
              : "No schedules in this chat.",
          ]);
          assert.deepEqual(f.to.slice(before), [owner]);
          assert.equal(prompts(dir).length, 0);
        } finally {
          await h.close();
        }
      }));
  }
}

test("official WA keeps schedule syntax behind explicit help", () =>
  withDir("wa-help-", async (dir) => {
    const h = await fixture(dir).start();
    try {
      assert.match(
        await h.say("/help"),
        /^\/crons - Manage reminders and agent tasks$/m,
      );
      assert.match(await h.say("/crons help"), /\/crons agent once/);
      for (const arg of ["oops", "once bad", "cancel bad", "cron bad"]) {
        assert.equal(
          await h.say("/crons " + arg),
          "Invalid schedule command. See /crons help.",
        );
      }
      assert.equal(prompts(dir).length, 0);
    } finally {
      await h.close();
    }
  }));

test("WhatsApp cron history shows failure reasons and keeps successful reports", () => {
  const store = new Store(":memory:");
  const scope = { bot: "test", chat_id: owner, timezone: "UTC" };
  const now = Date.parse("2026-01-01T00:00:00Z");
  const date = new Date(now).toISOString();
  const history = (input: string) =>
    whatsappCronCommand(store, scope, input, now);
  try {
    assert.equal(history("history"), "No runs in this chat.");
    for (const [id, state, result, error] of [
      [1, "succeeded", "Finished report.", null],
      [2, "failed", null, "Agent task timed out."],
      [3, "failed", null, null],
    ] as const) {
      store.run(
        `INSERT INTO agent_runs
           (bot,chat_id,schedule_id,text,trigger,state,created_at,updated_at,result,error)
         VALUES (?,?,?,'task','manual',?,?,?, ?,?)`,
        scope.bot,
        scope.chat_id,
        id,
        state,
        now,
        now,
        result,
        error,
      );
    }
    assert.equal(
      history("history 2"),
      `#2 · ${date} · failed · Agent task timed out.`,
    );
    assert.equal(
      history("history"),
      [
        `#3 · ${date} · failed`,
        `#2 · ${date} · failed · Agent task timed out.`,
        `#1 · ${date} · succeeded · Finished report.`,
      ].join("\n"),
    );
    assert.equal(history("history 4"), "No runs in this chat.");
  } finally {
    store.close();
  }
});
