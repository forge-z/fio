import assert from "node:assert/strict";
import { test } from "node:test";
import { prompts, withDir } from "./helpers.js";
import { fixture, owner } from "./wa-fixture.js";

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
