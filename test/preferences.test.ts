import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadConfig } from "../src/config.js";
import {
  fakeBot,
  harness,
  prompts,
  readAgentLog,
  withDir,
  type Harness,
} from "./helpers.js";

async function send(h: Harness, text: string, chat = "42") {
  await h.channel.push(text, chat, text);
  await h.relay.idle();
  return h.channel.texts().at(-1)!;
}

test("chat choices beat defaults on disk reopen, load, /new and process loss, without editing YAML", async () => {
  await withDir("fio-prefs-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const { command, args, cwd, env } = fakeBot(
      dir,
      {},
      { FAKE_OPTIONS: "yes" },
    ).agent;
    const yaml = stringify({
      bots: [
        {
          name: "test",
          channel: { type: "telegram", allowed_user_ids: [42, 43] },
          timezone: "UTC",
          agent: { command, args, cwd, env, model: "tiny", effort: "low" },
        },
      ],
    });
    writeFileSync(file, yaml);
    const bot = loadConfig(file).bots[0];
    let h = await harness(dir, bot);
    try {
      await send(h, "/model deep");
      await send(h, "/thinking high");
      await send(h, "another", "43");
      assert.deepEqual(
        readAgentLog(dir)
          .filter((l) => l.method === "session/set_config_option")
          .map((l) => l.params.value),
        ["deep", "high"],
      );
    } finally {
      await h.close();
    }
    const start = readAgentLog(dir).length;
    h = await harness(dir, bot);
    try {
      await send(h, "after restart");
      await send(h, "/new");
      await send(h, "after rotation");
      const calls = readAgentLog(dir)
        .slice(start)
        .filter((l) => l.method.startsWith("session/"))
        .map((l) => l.params.value ?? l.method);
      assert.deepEqual(calls, [
        "session/load",
        "deep",
        "high",
        "session/prompt",
        "session/prompt",
        "session/new",
        "deep",
        "high",
        "session/prompt",
      ]);
      await h.relay.closeAgents();
      // Simulate an adapter losing its own session on redeploy.
      const id = h.store.activeSession("test", "42")!.session_id;
      writeFileSync(join(dir, "agent-state", id + ".json"), "null");
      assert.match(await send(h, "missing adapter session"), /reply/);
      assert.deepEqual(
        readAgentLog(dir)
          .slice(-5)
          .map((l) => l.params.value ?? l.method),
        ["session/load", "session/new", "deep", "high", "session/prompt"],
      );
      await h.relay.closeAgents();
      bot.agent.env.FAKE_AGENT_LOAD = "0";
      await send(h, "cannot load");
      assert.deepEqual(
        readAgentLog(dir)
          .slice(-4)
          .map((l) => l.params.value ?? l.method),
        ["session/new", "deep", "high", "session/prompt"],
      );
      assert.equal(readFileSync(file, "utf8"), yaml);
      assert.equal(bot.agent.model, "tiny");
      assert.equal(bot.agent.effort, "low");
      assert.deepEqual(h.store.preferences("other", "42"), {});
      assert.deepEqual(h.store.preferences("test", "43"), {});
    } finally {
      await h.close();
    }
  });
});

test("incompatible effort is reported and removed on a confirmed model change", async () => {
  await withDir("fio-switch-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_OPTIONS: "yes" });
    bot.agent.model = "deep";
    bot.agent.effort = "high";
    const h = await harness(dir, bot);
    try {
      await send(h, "/thinking high");
      assert.match(await send(h, "/model tiny"), /high.*incompatible.*low/i);
      assert.deepEqual(h.store.preferences("test", "42"), { model: "tiny" });
      await h.relay.closeAgents();
      assert.match(await send(h, "go"), /reply/);
      assert.equal(prompts(dir).length, 1);
      assert.match(await send(h, "/model reset"), /reset/i);
      await send(h, "defaults");
      assert.deepEqual(
        readAgentLog(dir)
          .slice(-3)
          .map((l) => l.params.value ?? l.method),
        ["deep", "high", "session/prompt"],
      );
    } finally {
      await h.close();
    }
  });
});

test("stale preferences block inference but allow inspection, repair and offline reset", async () => {
  await withDir("fio-stale-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_OPTIONS: "yes" });
    const h = await harness(dir, bot);
    try {
      await send(h, "/model deep");
      await send(h, "/thinking high");
      await h.relay.closeAgents();
      bot.agent.env.FAKE_OPTIONS = "limited";
      assert.match(await send(h, "never replay"), /high.*\/model reset/i);
      assert.match(await send(h, "/thinking"), /high[^]*low/i);
      assert.match(await send(h, "/thinking low"), /Effort set to low/);
      await send(h, "works now");
      await h.relay.closeAgents();
      bot.agent.env.FAKE_OPTIONS = "none";
      assert.match(await send(h, "blocked again"), /deep.*\/model reset/i);
      assert.match(await send(h, "/model"), /not advertised.*reset/i);
      assert.match(await send(h, "/model reset"), /reset/i);
      await send(h, "after reset");
      assert.deepEqual(
        prompts(dir).map((p) => p.params.prompt![0].text!.split("\n").at(-1)),
        ["works now", "after reset"],
      );
    } finally {
      await h.close();
    }
  });
});

test("rejected and unconfirmed changes never become preferences", async () => {
  for (const mode of ["reject", "ignore"])
    await withDir("fio-reject-", async (dir) => {
      const h = await harness(dir, fakeBot(dir, {}, { FAKE_OPTIONS: mode }));
      try {
        assert.match(await send(h, "/model deep"), /Could not configure/);
        assert.deepEqual(h.store.preferences("test", "42"), {});
        assert.equal(prompts(dir).length, 0);
      } finally {
        await h.close();
      }
    });
});

test("an effort rejection preserves the confirmed model and previous effort", async () => {
  await withDir("fio-reject-effort-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_OPTIONS: "yes" });
    const h = await harness(dir, bot);
    try {
      await send(h, "/model deep");
      await send(h, "/thinking low");
      await h.relay.closeAgents();
      bot.agent.env.FAKE_OPTIONS = "reject-effort";
      assert.match(
        await send(h, "/thinking high"),
        /Could not configure effort.*rejected/,
      );
      assert.deepEqual(h.store.preferences("test", "42"), {
        model: "deep",
        effort: "low",
      });
      assert.match(await send(h, "go"), /reply/);
    } finally {
      await h.close();
    }
  });
});
