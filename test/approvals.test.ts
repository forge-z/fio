import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeBot, harness, withDir } from "./helpers.js";

const LIST = [
  "The agent asks for permission:",
  "Run `rm -rf build`",
  "",
  "1. Allow once",
  "2. Always allow",
  "3. Reject",
  "",
  "Reply with the number, or /stop.",
].join("\n");

test("permission request becomes a numbered approval; a reply picks the option", async () => {
  await withDir("fio-appr-allow-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("do it PERMISSION");
      const asked = await h.channel.waitFor(/Reply with the number/);
      assert.equal(asked.text, LIST);
      await h.channel.push("1");
      await h.relay.idle();
      assert.equal(h.channel.texts().at(-1), "permission: selected allow");
      const rows = h.store.all<{ state: string; choice: string }>(
        "SELECT state, choice FROM approvals",
      );
      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [{ state: "selected", choice: "allow" }],
      );
    } finally {
      await h.close();
    }
  });
});

test("a reply can deny; text that is not a number does not answer the approval", async () => {
  await withDir("fio-appr-deny-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("PERMISSION please");
      await h.channel.waitFor(/Reply with the number/);
      await h.channel.push("9");
      await h.channel.push("what does it do?");
      await h.channel.waitFor(/approval is waiting/);
      await h.channel.push("3");
      await h.channel.waitFor(/permission: selected reject/);
      await h.relay.idle();
      const rows = h.store.all<{ state: string; choice: string }>(
        "SELECT state, choice FROM approvals",
      );
      assert.equal(rows[0]!.choice, "reject");
    } finally {
      await h.close();
    }
  });
});

test("no reply within the timeout picks the reject option", async () => {
  await withDir("fio-appr-timeout-", async (dir) => {
    const bot = fakeBot(dir, { approvals: { timeoutMinutes: 0.005 } });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("PERMISSION");
      await h.channel.waitFor(/permission: selected reject/);
      await h.relay.idle();
      assert.ok(
        h.channel.texts().some((text) => /timed out; rejected/i.test(text)),
      );
      const rows = h.store.all<{ state: string; choice: string }>(
        "SELECT state, choice FROM approvals",
      );
      assert.equal(rows[0]!.state, "timeout");
      assert.equal(rows[0]!.choice, "reject");
    } finally {
      await h.close();
    }
  });
});

test("/stop during a pending approval answers cancelled", async () => {
  await withDir("fio-appr-stop-", async (dir) => {
    const h = await harness(dir, fakeBot(dir));
    try {
      await h.channel.push("PERMISSION");
      await h.channel.waitFor(/Reply with the number/);
      await h.channel.push("/stop");
      await h.relay.idle();
      const rows = h.store.all<{ state: string }>(
        "SELECT state FROM approvals",
      );
      assert.equal(rows[0]!.state, "cancelled");
      assert.ok(h.channel.texts().includes("Stopped."));
      assert.ok(
        !h.channel.texts().some((text) => text.startsWith("permission:")),
      );
      // The chat keeps working afterwards.
      await h.channel.push("1");
      await h.relay.idle();
      assert.match(h.channel.texts().at(-1)!, /^reply \d+ to: 1$/);
    } finally {
      await h.close();
    }
  });
});
