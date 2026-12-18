// Regression tests for the sectioned setup: root s applies everything once.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { withDir, fakeBot, readAgentLog } from "./helpers.js";
import { administer } from "../src/bots.js";
import { loadConfig, smartCronTimeoutFor } from "../src/config.js";
import { listProfiles } from "../src/profiles.js";
import { listenRestart } from "../src/restart.js";
import { readSecret } from "../src/secrets.js";
import { createSchedule } from "../src/schedule/schedules.js";
import { Store } from "../src/store.js";
import { DeckState, readDeckSettings } from "../src/deck/state.js";

const ROOT =
  "Fio setup\n1 - Harnesses\n2 - Bots\n3 - Search & extract\n4 - Smart Cron timeouts\n5 - Deck\ns - Save and restart";
const SECTION = "b - Back without saving\ns - Save and back";

async function isolated(prefix: string, fn: (dir: string) => Promise<void>) {
  const old = process.env;
  process.env = { PATH: "/usr/bin:/bin" };
  try {
    await withDir(prefix, fn);
  } finally {
    process.env = old;
  }
}

function capture(t: TestContext) {
  const output: string[] = [];
  t.mock.method(console, "log", (v: unknown) => output.push(String(v)));
  return output;
}

function drive(
  file: string,
  answers: string[],
  onPrompt: (prompt: string) => void = () => {},
) {
  const prompts: string[] = [];
  const hidden: string[] = [];
  async function ask(prompt: string, fallback = "") {
    prompts.push(prompt);
    onPrompt(prompt);
    assert.ok(answers.length, "Missing input for " + prompt);
    return answers.shift()! || fallback;
  }
  return administer(file, ask, async (prompt, secret) => {
    const value = await ask(prompt);
    if (secret) hidden.push(value);
    return value;
  }).then(() => {
    assert.deepEqual(answers, []);
    return { prompts, hidden };
  });
}

async function restarts(file: string) {
  const state = { calls: 0, close: () => {} };
  const server = await listenRestart(file, join(dirname(file), "data"), () => {
    state.calls++;
    return Promise.resolve();
  });
  state.close = () => server.close();
  return state;
}

function fixture(dir: string) {
  const file = join(dir, "fio.yaml");
  const bin = join(dir, "data/harnesses/claude/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "claude-agent-acp"])
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  return file;
}
const account = ["1", "1", "2", "work", "s"];
const newBot = (name: string, token: string) => [
  "1",
  "1",
  name,
  "2",
  "1",
  "3",
  "1",
  token,
  "42",
  "s",
];

test("root Deck setup saves hidden relay settings and pairs without restarting", async (t) =>
  isolated("fio-sections-deck-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const credential = "x".repeat(48);
    const result = await drive(file, [
      "5",
      "2",
      "wss://deck.example",
      "",
      credential,
      "1",
      "3",
      "4",
      "b",
      "s",
    ]);
    assert.deepEqual(result.hidden, [credential]);
    assert.deepEqual(readDeckSettings(join(dir, "data")), {
      enabled: true,
      serverId: "fio",
      url: "wss://deck.example/v1/deck",
      credential,
    });
    assert.match(output.join("\n"), /Pair Mac: fio\.[A-Za-z0-9_-]{16}/);
    assert.match(output.join("\n"), /No paired devices/);
    assert.match(
      output.join("\n"),
      /Deck changes are saved and applied immediately\. No Save and restart is needed\./,
    );
    assert.match(output.join("\n"), /b - Back to Fio setup/);
    assert.match(output.join("\n"), /Fio was not restarted/);
    assert.ok(!output.join("\n").includes(credential));
  }));

test("Deck devices use numbered selection and require confirmation naming the device", async (t) =>
  isolated("fio-sections-deck-revoke-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const state = new DeckState(join(dir, "data"));
    try {
      const pair = (label: string, now: number) => {
        const code = state.issueCode("fio", now).split(".")[1];
        return state.pair("fio", code, label, now)!;
      };
      const desk = pair("Desk Mac", 10);
      const travel = pair("Travel Mac", 20);
      const { prompts } = await drive(file, [
        "5",
        "4",
        "9",
        "4",
        "2",
        "",
        "4",
        "b",
        "4",
        "2",
        "yes",
        "b",
        "s",
      ]);
      assert.deepEqual(
        prompts.filter((prompt) => prompt.startsWith("Revoke ")),
        ['Revoke "Travel Mac"? (y/N)', 'Revoke "Travel Mac"? (y/N)'],
      );
      const text = output.join("\n");
      assert.match(text, /1 - Desk Mac.*\n2 - Travel Mac/);
      assert.match(text, /Invalid device number\./);
      assert.match(text, /Revocation cancelled\./);
      assert.match(text, /Device revoked: "Travel Mac"\./);
      assert.ok(!text.includes(travel.device.id));
      assert.ok(state.device("fio", desk.token));
      assert.equal(state.device("fio", travel.token), undefined);
    } finally {
      state.close();
    }
  }));

test("bot editor saves Deck only without Team tags or gateway credentials", async (t) =>
  isolated("fio-sections-deck-only-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "desk",
            teams: ["old"],
            agent: { command: process.execPath },
          },
        ],
      }),
    );
    const server = await restarts(file);
    try {
      await drive(file, [
        "2",
        "2",
        "1",
        "2",
        "4",
        "2",
        "",
        "4",
        "-",
        "s",
        "s",
        "s",
      ]);
      const [bot] = loadConfig(file, {}).bots;
      assert.equal(bot.deck, true);
      assert.equal(bot.channel, undefined);
      assert.deepEqual(bot.teams, []);
      assert.match(output.join("\n"), /Gateway set to Deck only/);
      assert.doesNotMatch(
        output.join("\n"),
        /Toggle Deck alongside this gateway/,
      );
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));

test("Team edits multiple tags, keeps or clears them, and replaces old HTTP settings", async (t) =>
  isolated("fio-sections-teams-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        a2a: { peers: { obsolete: { url: "https://example.com" } } },
        bots: [
          {
            name: "researcher",
            a2a_peers: ["obsolete"],
            agent: { command: process.execPath, args: ["--version"] },
          },
        ],
      }),
    );
    const teamMenu = ["2", "2", "1", "4"];
    const save = ["s", "s", "s"];
    const server = await restarts(file);
    try {
      await drive(file, [
        ...teamMenu,
        " research, support, research ",
        "4",
        "",
        ...save,
      ]);
      assert.match(output.join("\n"), /4 - Team\s+research, support/);
      assert.deepEqual(loadConfig(file, {}).bots[0].teams, [
        "research",
        "support",
      ]);
      assert.doesNotMatch(readFileSync(file, "utf8"), /a2a|obsolete/);
      assert.equal(loadConfig(file, {}).bots[0].channel, undefined);
      // Clearing team tags on a headless bot cannot be saved without a gateway.
      await drive(file, [...teamMenu, "-", "s", "b", "b", "s"]);
      assert.match(
        output.join("\n"),
        /Choose a name, harness, and either a gateway or at least one Team tag before saving\./,
      );
      assert.deepEqual(loadConfig(file, {}).bots[0].teams, [
        "research",
        "support",
      ]);
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));

test("o editor do bot configura e restaura a validade do handoff", async (t) =>
  isolated("fio-sections-handoff-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "pesquisa",
            teams: ["research"],
            agent: { command: process.execPath },
          },
        ],
      }),
    );
    const edit = ["2", "2", "1", "5"];
    const save = ["s", "s", "s"];
    const server = await restarts(file);
    try {
      assert.equal(loadConfig(file, {}).bots[0].handoffTtlHours, 24);
      await drive(file, [...edit, "0", "5", "6", ...save]);
      assert.match(output.join("\n"), /Invalid handoff TTL/);
      assert.equal(loadConfig(file, {}).bots[0].handoffTtlHours, 6);
      await drive(file, [...edit, "default", ...save]);
      assert.equal(loadConfig(file, {}).bots[0].handoffTtlHours, 24);
    } finally {
      server.close();
    }
  }));

test("setup stages a per-task timeout in fio.yaml and can reset it", async (t) =>
  isolated("fio-sections-cron-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const original =
      "bots:\n  - name: Editor\n    teams: [ops]\n    agent: {command: node}\n";
    writeFileSync(file, original);
    const store = new Store(join(dir, "data/fio.sqlite"));
    const server = await restarts(file);
    try {
      const scope = { bot: "Editor", chat_id: "42", timezone: "UTC" };
      createSchedule(store, scope, "private task", { afterMinutes: 1 }, 0, {});
      createSchedule(store, scope, "reminder", { afterMinutes: 1 }, 0);
      const minutes = () =>
        smartCronTimeoutFor(
          loadConfig(file, {}).bots[0].smartCronTimeoutMinutes,
          1,
        );

      await drive(file, ["4", "2", "1", "1441", "1", "30", "b", "s"]);
      assert.equal(minutes(), null);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(server.calls, 0);
      await drive(file, ["4", "1", "30", "s", "s"], () => {
        assert.equal(minutes(), null);
      });
      assert.equal(minutes(), 30);
      assert.match(
        readFileSync(file, "utf8"),
        /smart_cron_timeout_minutes: \{ "?1"?: 30 \}/,
      );
      assert.equal(server.calls, 1);
      assert.match(output.join("\n"), /#1 · Editor · 30 min/);
      assert.match(output.join("\n"), /Invalid schedule ID/);
      assert.match(output.join("\n"), /Invalid timeout/);
      assert.doesNotMatch(output.join("\n"), /private task|#2 ·/);

      await drive(file, ["4", "1", "default", "s", "s"]);
      assert.equal(minutes(), null);
      assert.equal(server.calls, 2);
    } finally {
      server.close();
      store.close();
    }
  }));

test("the bot editor does not show Antigravity approvals and preserves existing overrides", async (t) =>
  isolated("fio-sections-agy-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const command = join(dir, "agy");
    writeFileSync(command, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "researcher",
            teams: ["research"],
            agent: { command, args: ["acp"] },
            approvals: { timeout_minutes: 15, antigravity_mode: "auto" },
          },
        ],
      }),
    );
    await drive(file, ["2", "2", "1", "s", "s", "s"]);
    assert.match(output.join("\n"), /Bot · researcher/);
    assert.doesNotMatch(output.join("\n"), /Antigravity approvals/);
    assert.deepEqual(loadConfig(file, {}).bots[0].approvals, {
      timeoutMinutes: 15,
      antigravityMode: "auto",
    });
  }));

for (const [input, mode] of [
  ["2", "auto"],
  ["1", "default"],
  ["", undefined],
] as const) {
  test(`first Antigravity install configures ${mode ?? "Agent-managed"} approvals, adding an account does not`, async (t) =>
    isolated("fio-install-agy-", async (dir) => {
      const output = capture(t);
      const file = fixture(dir);
      const dataDir = join(dir, "data");
      const modeFile = join(dataDir, "profiles", "antigravity.json");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      process.env.PATH = bin + ":" + process.env.PATH;
      const python = join(bin, "python3");
      const install = ["1", "1", "3", "work"];
      const exit = ["s", "s"];
      writeFileSync(python, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      const failed = await drive(file, [...install, ...exit]);
      assert.match(
        output.join("\n"),
        /Installation failed. Account not saved./,
      );
      assert.ok(!failed.prompts.includes("Approval mode"));
      assert.equal(existsSync(modeFile), false);

      writeFileSync(
        python,
        '#!/bin/sh\nprintf "#!/bin/sh\\nexit 0\\n" > "$6"\nchmod 700 "$6"\n',
      );
      const first = await drive(
        file,
        [...install, "invalid", input, ...exit],
        (prompt) => {
          if (prompt === "Approval mode")
            assert.ok(
              existsSync(join(dataDir, "harnesses/agy/node_modules/.bin/agy")),
            );
        },
      );
      assert.equal(
        first.prompts.filter((p) => p === "Approval mode").length,
        2,
      );
      assert.match(
        output.join("\n"),
        /Auto \(allows workspace edits and sandboxed commands without asking\)/,
      );
      assert.match(output.join("\n"), /Invalid choice\./);
      const read = () =>
        existsSync(modeFile)
          ? JSON.parse(readFileSync(modeFile, "utf8"))
          : undefined;
      assert.deepEqual(read(), mode ? { mode } : undefined);

      output.length = 0;
      const second = await drive(file, ["1", "1", "3", "personal", ...exit]);
      assert.ok(!second.prompts.includes("Approval mode"));
      assert.doesNotMatch(
        output.join("\n"),
        /Antigravity approvals|Installing/,
      );
      assert.deepEqual(read(), mode ? { mode } : undefined);
      assert.deepEqual(
        listProfiles(dataDir, [])
          .filter((p) => p.preset === "agy" && p.agent.env.FIO_PROFILE)
          .map((p) => p.name),
        ["work", "personal"],
      );
    }));
}

test("setup configures bot-wide Smart Cron timeout alone and combined with task overrides", async (t) =>
  isolated("fio-sections-cron-bot-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const original =
      "bots:\n  - name: Editor\n    teams: [ops]\n    agent: {command: node}\n";
    writeFileSync(file, original);
    const server = await restarts(file);
    try {
      // Works even before any Smart Cron tasks exist in fio.sqlite.
      await drive(file, ["4", "editor", "30", "s", "s"]);
      assert.equal(loadConfig(file, {}).bots[0].smartCronTimeoutMinutes, 30);
      assert.match(
        readFileSync(file, "utf8"),
        /smart_cron_timeout_minutes: 30/,
      );
      assert.match(output.join("\n"), /Editor · 30 min/);
      assert.equal(server.calls, 1);

      // Combine bot-wide default with a per-task override, then simplify back.
      const store = new Store(join(dir, "data/fio.sqlite"));
      try {
        const scope = { bot: "Editor", chat_id: "42", timezone: "UTC" };
        createSchedule(
          store,
          scope,
          "private task",
          { afterMinutes: 1 },
          0,
          {},
        );
        await drive(file, ["4", "1", "45", "s", "s"]);
        assert.deepEqual(loadConfig(file, {}).bots[0].smartCronTimeoutMinutes, {
          default: 30,
          1: 45,
        });
        assert.match(
          readFileSync(file, "utf8"),
          /smart_cron_timeout_minutes: \{ default: 30, "?1"?: 45 \}/,
        );

        // Resetting the task override simplifies back to a plain integer.
        await drive(file, ["4", "1", "default", "s", "s"]);
        assert.equal(loadConfig(file, {}).bots[0].smartCronTimeoutMinutes, 30);
        assert.match(
          readFileSync(file, "utf8"),
          /smart_cron_timeout_minutes: 30\b/,
        );

        // Resetting the bot default removes smart_cron_timeout_minutes.
        await drive(file, ["4", "Editor", "default", "s", "s"]);
        assert.equal(
          loadConfig(file, {}).bots[0].smartCronTimeoutMinutes,
          undefined,
        );
        assert.doesNotMatch(
          readFileSync(file, "utf8"),
          /smart_cron_timeout_minutes/,
        );
      } finally {
        store.close();
      }
    } finally {
      server.close();
    }
  }));
test("root and sections offer only the save contract, never q", async (t) =>
  isolated("fio-sections-", async (dir) => {
    const output = capture(t);
    const file = join(dir, "fio.yaml");
    await drive(file, ["q", "1", "b", "2", "b", "3", "b", "s"]);
    const text = output.join("\n");
    assert.ok(text.includes(ROOT), text);
    assert.ok(text.includes(SECTION));
    assert.doesNotMatch(text, /^q - |Save, quit|quit and restart/m);
    assert.match(text, /Invalid choice/);
    assert.match(text, /1 - New\n/);
    assert.doesNotMatch(
      text,
      /Add account|Remove account|Rename tag|Uninstall harness|Check for updates|Edit bot|Delete bot/,
    );
    assert.match(text, /1 - New bot/);
    assert.match(text, /Primary provider\s+None/);
    assert.match(text, /Fallback provider\s+None/);
    assert.match(text, /Nothing to save\. Fio was not restarted\./);
    assert.ok(!existsSync(file));
  }));

test("harness actions appear only when applicable; New and Add account save and guide login now", async (t) =>
  isolated("fio-sections-harness-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const menus: string[] = [];
    let mark = 0;
    await drive(
      file,
      ["1", "1", "2", "work", "2", "1", "personal", "s", "s"],
      (prompt) => {
        if (prompt === "Choice") menus.push(output.slice(mark).join("\n"));
        mark = output.length;
      },
    );
    const harness = menus.filter((menu) => menu.includes("1 - New\n"));
    assert.match(
      harness[0],
      /1 - New\n2 - Add account\n3 - Uninstall harness\n/,
    );
    assert.match(
      harness[1],
      /1 - New\n2 - Add account\n3 - Rename tag\n4 - Uninstall harness\n/,
    );
    assert.match(
      harness[2],
      /1 - New\n2 - Add account\n3 - Remove account\n4 - Rename tag\n5 - Uninstall harness\n/,
    );
    const text = output.join("\n");
    assert.match(text, /fio login work/);
    assert.match(text, /fio login personal/);
    const index = JSON.parse(
      readFileSync(join(dir, "data/profiles/index.json"), "utf8"),
    ) as Array<{ name: string }>;
    assert.deepEqual(index.map((p) => p.name).sort(), ["personal", "work"]);
  }));

test("Check for updates lists every installed harness and only installs a confirmed newer version", async (t) =>
  isolated("fio-update-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    const root = join(dir, "data/harnesses");
    const manifests = (preset: string, name: string, version: string) => {
      const path = join(root, preset, "node_modules", name, "package.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ version }));
      return path;
    };
    const claude = manifests("claude", "@anthropic-ai/claude-code", "2.1.9");
    const adapter = manifests(
      "claude",
      "@agentclientprotocol/claude-agent-acp",
      "0.118.1",
    );
    for (const id of ["opencode", "agy", "copilot"]) {
      const bin = join(root, id, "node_modules/.bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, id), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    }
    manifests("opencode", "opencode-ai", "1.19.6");
    manifests("copilot", "@github/copilot", "1.0.128");
    const versions = new Map([
      ["@anthropic-ai/claude-code", "2.1.10"],
      ["@agentclientprotocol/claude-agent-acp", "0.117.9"],
      ["@github/copilot", "1.0.128"],
    ]);
    const lookedUp: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const name = decodeURIComponent(new URL(url).pathname.split("/")[1]);
      lookedUp.push(name);
      const version = versions.get(name);
      return version
        ? Response.json({ version })
        : new Response(null, { status: 503 });
    });
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    writeFileSync(
      join(dir, "npm"),
      `#!/bin/sh
[ "$#" -eq 7 ] && [ "$1 $2" = "install --prefix" ] && [ "$6 $7" = "--save-exact @anthropic-ai/claude-code@2.1.10" ] || exit 1
printf '%s' '{"version":"2.1.10"}' > "$3/node_modules/@anthropic-ai/claude-code/package.json"
`,
      { mode: 0o700 },
    );
    await drive(file, ["1", "4", "1", "n", "b", "b", "s"]);
    assert.equal(JSON.parse(readFileSync(claude, "utf8")).version, "2.1.9");
    assert.deepEqual(
      lookedUp.sort(),
      [...versions.keys(), "opencode-ai"].sort(),
    );
    await drive(file, ["1", "4", "1", "yes", "b", "s"]);
    const text = output.join("\n");
    assert.match(text, /@anthropic-ai\/claude-code: 2\.1\.9 → 2\.1\.10/);
    assert.doesNotMatch(text, /0\.118\.1 → 0\.117\.9/);
    assert.match(text, /OpenCode · could not check/);
    assert.match(text, /GitHub Copilot · up to date/);
    assert.match(text, /Antigravity CLI · bundled by Fio/);
    assert.match(text, /Updated Claude Code\. Restart Fio/);
    assert.equal(JSON.parse(readFileSync(claude, "utf8")).version, "2.1.10");
    assert.equal(JSON.parse(readFileSync(adapter, "utf8")).version, "0.118.1");
    assert.ok(!existsSync(file));
  }));

test("bot drafts survive reopen, only root s publishes once and restarts", async (t) =>
  isolated("fio-sections-bots-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    await drive(file, [...account, "s"]);
    const server = await restarts(file);
    try {
      let roots = 0;
      await drive(
        file,
        ["2", ...newBot("one", "123:synthetic"), "s", "2", "s", "s"],
        () => {
          if (output.at(-1)?.endsWith("s - Save and restart")) {
            roots++;
            if (roots < 3) assert.ok(!existsSync(file), "published early");
          }
        },
      );
      assert.equal(roots, 3);
      assert.equal(server.calls, 1);
      const config = loadConfig(file);
      assert.equal(config.bots[0].name, "one");
      assert.ok(config.bots[0].channel);
      assert.equal(
        readSecret(config.dataDir, config.bots[0].channel.tokenEnv!),
        "123:synthetic",
      );
      const text = output.join("\n");
      assert.match(text, /Unsaved changes: Bots/);
      assert.match(text, /1 - Name\s+Required/);
      assert.match(text, /2 - Harness\s+Required/);
      assert.match(text, /3 - Gateway\s+Required/);
      assert.match(text, /4 - MCP\s+None/);
      assert.match(text, /Fio restarted\./);
      assert.doesNotMatch(text, /synthetic/);
    } finally {
      server.close();
    }
  }));

test("b discards only its own edits and credentials", async (t) =>
  isolated("fio-sections-discard-", async (dir) => {
    capture(t);
    const file = fixture(dir);
    await drive(file, [...account, "s"]);
    const server = await restarts(file);
    try {
      const second = newBot("two", "456:other");
      second[second.length - 1] = "b";
      await drive(file, [
        "2",
        ...newBot("one", "123:synthetic"),
        ...second,
        "s",
        "s",
      ]);
      const config = loadConfig(file);
      assert.deepEqual(
        config.bots.map((bot) => bot.name),
        ["one"],
      );
      assert.equal(readdirSync(join(dir, "data/credentials")).length, 1);
      const before = readFileSync(file, "utf8");
      // A section b discards the edits staged inside it.
      await drive(file, [
        "2",
        "2",
        "1",
        "2",
        "1",
        "123:rotated",
        "7",
        "s",
        "b",
        "s",
      ]);
      assert.equal(readFileSync(file, "utf8"), before);
      assert.equal(readdirSync(join(dir, "data/credentials")).length, 1);
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));

test("existing bot shows values, keeps its name and refuses a gateway change with history before secrets", async (t) =>
  isolated("fio-sections-history-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "keep",
            channel: {
              type: "telegram",
              token_env: "KEEP_TOKEN",
              allowed_user_ids: [42],
            },
            agent: {
              command: join(
                dir,
                "data/harnesses/claude/node_modules/.bin/claude-agent-acp",
              ),
            },
          },
        ],
      }),
    );
    mkdirSync(join(dir, "data/bots/keep"), { recursive: true });
    writeFileSync(join(dir, "data/bots/keep/history"), "keep");
    const before = readFileSync(file, "utf8");
    const { hidden } = await drive(file, [
      "2",
      "2",
      "1",
      "9", // An unmapped choice must not open a hidden action.
      "2",
      "2",
      "b",
      "b",
      "s",
    ]);
    assert.deepEqual(hidden, []);
    const text = output.join("\n");
    assert.match(text, /Bot · keep\n1 - Harness/);
    assert.doesNotMatch(text, / - Name/);
    assert.match(text, /2 - Gateway\s+Telegram · 42/);
    assert.match(text, /Invalid choice/);
    assert.match(text, /history[\s\S]*new bot/i);
    assert.match(text, /Edit bot\n3 - Delete bot/);
    assert.equal(readFileSync(file, "utf8"), before);
  }));

test("a saved WhatsApp bot with history refuses token replacement before asking for it", async (t) =>
  isolated("fio-sections-wa-history-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "luna",
            channel: { type: "whatsapp_agent", token_env: "LUNA_KEY" },
            agent: {
              command: join(
                dir,
                "data/harnesses/claude/node_modules/.bin/claude-agent-acp",
              ),
            },
          },
        ],
      }),
    );
    mkdirSync(join(dir, "data/bots/luna"), { recursive: true });
    writeFileSync(join(dir, "data/bots/luna/history"), "keep");
    const before = readFileSync(file, "utf8");
    const { prompts, hidden } = await drive(file, [
      "2",
      "2",
      "1",
      "2",
      "2",
      "b",
      "b",
      "s",
    ]);
    assert.deepEqual(hidden, []);
    assert.ok(!prompts.some((p) => /WhatsApp agent token/.test(p)));
    assert.match(output.join("\n"), /history[\s\S]*new bot/i);
    assert.equal(readFileSync(file, "utf8"), before);
  }));

test("Harness goes straight into model and thinking from a fresh ACP without a consent question", async (t) =>
  isolated("fio-sections-model-", async (dir) => {
    capture(t);
    const file = join(dir, "fio.yaml");
    const cwd = join(dir, "agent");
    mkdirSync(cwd);
    const { command, args, env } = fakeBot(
      cwd,
      {},
      { FAKE_OPTIONS: "yes" },
    ).agent;
    writeFileSync(
      file,
      "# preserved\n" +
        stringify({
          bots: [
            {
              name: "fixture",
              channel: { type: "console" },
              agent: { command, args, env, cwd },
            },
          ],
        }),
    );
    const server = await restarts(file);
    try {
      const { prompts } = await drive(file, [
        "2",
        "2",
        "1",
        "1",
        "",
        "2",
        "2",
        "s",
        "s",
        "s",
      ]);
      assert.ok(!prompts.some((p) => /Start the installed ACP/.test(p)));
      const [bot] = loadConfig(file).bots;
      assert.equal(bot.agent.model, "deep");
      assert.equal(bot.agent.effort, "high");
      assert.match(readFileSync(file, "utf8"), /^# preserved/);
      assert.ok(!readAgentLog(cwd).some((e) => e.method === "session/prompt"));
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));

test("search & extract stages until root s and discards on b", async (t) =>
  isolated("fio-sections-web-", async (dir) => {
    capture(t);
    const file = join(dir, "fio.yaml");
    const web = join(dir, "data/web.json");
    await drive(file, ["3", "1", "exa", "fake-key", "b", "s"]);
    assert.ok(!existsSync(web));
    let seen = false;
    await drive(file, ["3", "1", "exa", "fake-key", "s", "s"], (prompt) => {
      if (prompt === "Choice" && !seen && existsSync(join(dir, "data"))) {
        seen = existsSync(web);
      }
    });
    assert.ok(!seen, "web settings published before root s");
    assert.match(readFileSync(web, "utf8"), /exa/);
  }));

test("a new bot cannot be staged without its required fields", async (t) =>
  isolated("fio-sections-required-", async (dir) => {
    const output = capture(t);
    const file = join(dir, "fio.yaml");
    await drive(file, ["2", "1", "s", "b", "b", "s"]);
    assert.match(
      output.join("\n"),
      /Choose a name, harness, and either a gateway or at least one Team tag before saving\./,
    );
    assert.ok(!existsSync(file));
  }));

test("setup supports creating a headless bot with team tags and blocks orphan headless bots", async (t) =>
  isolated("fio-sections-headless-", async (dir) => {
    const output = capture(t);
    const file = join(dir, "fio.yaml");
    const server = await restarts(file);
    try {
      // New bot -> name "worker", custom harness, Gateway -> 3 (None), try save (blocked), add Team "research", save.
      await drive(file, [
        "2",
        "1",
        "1",
        "worker",
        "2",
        "c",
        `${process.execPath} --version`,
        "",
        "3",
        "3",
        "s",
        "5",
        "research",
        "s",
        "s",
        "s",
      ]);
      const text = output.join("\n");
      assert.match(text, /3 - None \(headless; requires Team tags\)/);
      assert.match(
        text,
        /Choose a name, harness, and either a gateway or at least one Team tag before saving\./,
      );
      const config = loadConfig(file, {});
      assert.equal(config.bots.length, 1);
      assert.equal(config.bots[0].name, "worker");
      assert.equal(config.bots[0].channel, undefined);
      assert.deepEqual(config.bots[0].teams, ["research"]);
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));

test("setup allows switching a fresh gateway bot to headless when it has a team tag", async (t) =>
  isolated("fio-sections-switch-headless-", async (dir) => {
    const output = capture(t);
    const file = fixture(dir);
    writeFileSync(
      file,
      stringify({
        bots: [
          {
            name: "helper",
            teams: ["ops"],
            channel: { type: "telegram", allowed_user_ids: [1] },
            agent: { command: process.execPath, args: ["--version"] },
          },
        ],
      }),
    );
    const server = await restarts(file);
    try {
      // Bots -> Edit bot -> helper -> Gateway -> 3 (None) -> save -> save -> save
      await drive(file, ["2", "2", "1", "2", "3", "s", "s", "s"]);
      assert.match(output.join("\n"), /5 - Toggle Deck alongside this gateway/);
      assert.match(output.join("\n"), /Gateway set to None \(headless\)\./);
      const config = loadConfig(file, {});
      assert.equal(config.bots[0].channel, undefined);
      assert.deepEqual(config.bots[0].teams, ["ops"]);
      assert.equal(server.calls, 1);
    } finally {
      server.close();
    }
  }));
