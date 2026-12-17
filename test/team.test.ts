import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HeadlessChannel } from "../src/channels/headless.js";
import { parseConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import {
  FakeChannel,
  fakeBot,
  prompts,
  promptText,
  readAgentLog,
  withDir,
} from "./helpers.js";

const request = (...args: object[]) => "TEAM_TEST: " + JSON.stringify(args);

test("team tags must be a list of strings", () => {
  assert.throws(
    () =>
      parseConfig("bots: [{name: alpha, teams: [1], agent: {command: node}}]", {
        baseDir: process.cwd(),
        env: {},
      }),
    /teams must be a list of strings/,
  );
});

test("team tool discovers matching running bots and delegates in their own sessions without loops", async () =>
  withDir("fio-team-test-", async (dir) => {
    const store = new Store(":memory:");
    const channel = new FakeChannel();
    const relays: Relay[] = [];
    function relay(
      name: string,
      teams: string[],
      gateway = false,
      enabled = true,
    ) {
      const cwd = join(dir, name);
      mkdirSync(cwd);
      const bot = fakeBot(
        cwd,
        { name, teams, enabled, ...(gateway ? {} : { channel: undefined }) },
        gateway ? {} : { FAKE_PROBE_PERMISSION: "1" },
      );
      const instance = new Relay({
        bot,
        store,
        channel: gateway ? channel : new HeadlessChannel(),
        teamPeers: () => relays,
        log: { info() {}, warn() {}, error() {} },
      });
      relays.push(instance);
      return instance;
    }
    const alpha = relay("alpha", ["research", "support"], true);
    const beta = relay("beta", ["research"]);
    const gamma = relay("gamma", ["support"]);
    const other = relay("other", ["Support"]);
    relay("disabled", ["research"], false, false);
    try {
      await Promise.all(
        [alpha, beta, gamma, other].map((item) => item.start()),
      );
      await channel.push("private alpha history");
      await alpha.idle();
      await channel.push(
        request(
          {},
          { bot: "other", task: "unreachable" },
          { bot: "gamma", task: "support task" },
          {
            bot: "beta",
            task: request({ bot: "alpha", task: "re-enter alpha" }),
          },
        ),
      );
      const response = await channel.waitFor(/Available teammates:/);
      assert.match(response.text, /Available teammates: beta, gamma/);
      assert.match(response.text, /No available teammate by that name/);
      assert.match(response.text, /reply 1 to: support task/);
      assert.match(response.text, /Team call would create a loop/);
      await alpha.idle();
      assert.equal(prompts(join(dir, "alpha")).length, 2);
      assert.equal(prompts(join(dir, "other")).length, 0);
      assert.equal(prompts(join(dir, "disabled")).length, 0);
      for (const peer of [beta, gamma]) {
        const bot = peer.botConfig;
        const log = readAgentLog(bot.agent.cwd);
        const opened = log.find((row) => row.method === "session/new")!;
        assert.equal(opened.params.cwd, bot.agent.cwd);
        assert.deepEqual(
          (
            opened.params.mcpServers as Array<{ name: string; args: string[] }>
          ).map(({ name, args }) =>
            name === "fio-memory"
              ? [name, args[args.indexOf("--dir") + 1]]
              : [name],
          ),
          [["fio-memory", bot.memoryDir], ["fio-team"]],
        );
        assert.deepEqual(
          log.find((row) => row.method === "probe/permission")?.params,
          { outcome: "cancelled" },
        );
        const [prompt] = prompts(bot.agent.cwd);
        assert.match(promptText(prompt), /Task delegated by teammate alpha/);
        assert.doesNotMatch(promptText(prompt), /private alpha history/);
        assert.equal(
          store.db
            .prepare("SELECT id FROM sessions WHERE bot = ?")
            .get(bot.name),
          undefined,
        );
      }
    } finally {
      await Promise.all(relays.map((item) => item.stop()));
      store.close();
    }
  }));
