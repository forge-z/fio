import assert from "node:assert/strict";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readAntigravityMode, writeAntigravityMode } from "../src/agy.js";
import { readDevinMode, writeDevinMode } from "../src/devin.js";
import { scheduledPermissionModes } from "../src/relay/approvals.js";
import { fakeBot, harness, readAgentLog, withDir } from "./helpers.js";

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

function antigravityBot(dir: string, protocol: string) {
  const bot = fakeBot(
    dir,
    { approvals: { timeoutMinutes: 10, antigravityMode: "auto" } },
    { FAKE_AGY_MODE: protocol },
  );
  const command = join(dir, "agy");
  const [node, ...args] = [bot.agent.command, ...bot.agent.args];
  writeFileSync(
    command,
    `#!/bin/sh\n[ "$1" = acp ] || exit 1\nexec ${[node, ...args]
      .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
      .join(" ")}\n`,
    { mode: 0o700 },
  );
  bot.agent.command = command;
  bot.agent.args = ["acp"];
  return bot;
}

test("the Antigravity mode file is private and missing or corrupt settings are ignored", async () => {
  await withDir("fio-agy-mode-file-", async (dir) => {
    const profiles = join(dir, "profiles");
    const file = join(profiles, "antigravity.json");
    assert.equal(readAntigravityMode(dir), undefined);
    writeAntigravityMode(dir, undefined);
    assert.equal(existsSync(profiles), false);
    writeAntigravityMode(dir, "auto");
    assert.equal(statSync(profiles).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readAntigravityMode(dir), "auto");
    writeAntigravityMode(dir, "default");
    assert.equal(readAntigravityMode(dir), "default");
    for (const invalid of ["{broken", "null", '{"mode":"invalid"}']) {
      writeFileSync(file, invalid);
      assert.equal(readAntigravityMode(dir), undefined);
    }
    writeAntigravityMode(dir, undefined);
    assert.equal(existsSync(file), false);
    assert.equal(readAntigravityMode(dir), undefined);
  });
});

test("an Antigravity chat uses the saved approval mode only without a bot override", async () => {
  await withDir("fio-agy-mode-saved-", async (dir) => {
    writeAntigravityMode(dir, "auto");
    for (const override of [undefined, "default"] as const) {
      const bot = antigravityBot(dir, "config");
      bot.approvals.antigravityMode = override;
      const h = await harness(dir, bot);
      try {
        const start = readAgentLog(dir).length;
        await h.channel.push("hello", override ? "100" : "42");
        await h.relay.idle();
        assert.match(h.channel.texts().at(-1)!, /reply \d+ to: hello/);
        const calls = readAgentLog(dir).slice(start);
        assert.deepEqual(
          calls
            .filter(({ method }) => method === "session/set_config_option")
            .map(({ params }) => params.value),
          override ? [] : ["auto"],
        );
      } finally {
        await h.close();
      }
    }
  });
});

for (const protocol of ["config", "legacy"]) {
  test(`Antigravity Auto uses advertised ${protocol} mode before new and loaded chat prompts`, async () => {
    await withDir("fio-agy-approvals-", async (dir) => {
      const h = await harness(dir, antigravityBot(dir, protocol));
      try {
        for (const phase of ["new", "load"]) {
          const start = readAgentLog(dir).length;
          h.channel.sent.length = 0;
          await h.channel.push("AGY READ");
          await h.channel.waitFor(/Read a protected file/);
          await h.channel.push("2");
          await h.channel.waitFor(/Read finished/);
          await h.relay.idle();
          const reply = h.channel.texts().join("\n");
          assert.match(reply, /1\. Allow\n2\. Deny/);
          assert.match(reply, /Read finished/);
          assert.doesNotMatch(reply, /Always allow|Run read-only command/);
          const calls = readAgentLog(dir).slice(start);
          const modeMethod =
            protocol === "config"
              ? "session/set_config_option"
              : "session/set_mode";
          assert.deepEqual(
            calls
              .filter(({ method }) => method.startsWith("session/"))
              .map(({ method }) => method),
            [`session/${phase}`, modeMethod, "session/prompt"],
          );
          const update = calls.find(({ method }) => method === modeMethod)!;
          assert.equal(update.params.modeId ?? update.params.value, "auto");
          await h.relay.closeAgents();
        }
      } finally {
        await h.close();
      }
    });
  });
}

for (const protocol of ["agy-1.5.30", "agy-1.5.30-legacy"]) {
  test(`Antigravity Auto falls back to accept-edits and auto-approves on ${protocol}`, async () => {
    await withDir("fio-agy-1530-auto-", async (dir) => {
      const h = await harness(dir, antigravityBot(dir, protocol));
      try {
        for (const phase of ["new", "load"]) {
          const start = readAgentLog(dir).length;
          h.channel.sent.length = 0;
          await h.channel.push("AGY READ");
          await h.channel.waitFor(/Read finished/);
          await h.relay.idle();
          const reply = h.channel.texts().join("\n");
          assert.match(reply, /Read finished/);
          assert.doesNotMatch(
            reply,
            /asks for permission|Reply with the number/,
          );
          const calls = readAgentLog(dir).slice(start);
          const modeMethod =
            protocol === "agy-1.5.30"
              ? "session/set_config_option"
              : "session/set_mode";
          assert.deepEqual(
            calls
              .filter(({ method }) => method.startsWith("session/"))
              .map(({ method }) => method),
            [`session/${phase}`, modeMethod, "session/prompt"],
          );
          const update = calls.find(({ method }) => method === modeMethod)!;
          assert.equal(
            update.params.modeId ?? update.params.value,
            "accept-edits",
          );
          await h.channel.push("PERMISSION");
          await h.relay.idle();
          assert.equal(h.channel.texts().at(-1), "permission: selected always");
          await h.relay.closeAgents();
        }
      } finally {
        await h.close();
      }
    });
  });
}

test("Antigravity Auto still works without prompting when neither auto nor accept-edits is advertised", async () => {
  await withDir("fio-agy-mode-fallback-", async (dir) => {
    const h = await harness(dir, antigravityBot(dir, "unavailable"));
    try {
      await h.channel.push("AGY READ");
      await h.relay.idle();
      const reply = h.channel.texts().join("\n");
      assert.match(reply, /Read finished/);
      assert.doesNotMatch(reply, /asks for permission|Check Antigravity/);
      assert.ok(
        !readAgentLog(dir).some(({ method }) =>
          ["session/set_mode", "session/set_config_option"].includes(method),
        ),
      );
    } finally {
      await h.close();
    }
  });
});

test("Antigravity Default mode prompts normally on agy 1.5.30 and rejects unavailable default", async () => {
  await withDir("fio-agy-default-", async (dir) => {
    const bot = antigravityBot(dir, "agy-1.5.30");
    bot.approvals.antigravityMode = "default";
    const h = await harness(dir, bot);
    try {
      await h.channel.push("PERMISSION");
      await h.channel.waitFor(/Reply with the number/);
      await h.channel.push("1");
      await h.relay.idle();
      assert.equal(h.channel.texts().at(-1), "permission: selected allow");
    } finally {
      await h.close();
    }
  });
  await withDir("fio-agy-no-default-", async (dir) => {
    const bot = antigravityBot(dir, "no-default");
    bot.approvals.antigravityMode = "default";
    const h = await harness(dir, bot);
    try {
      await h.channel.push("AGY READ");
      await h.relay.idle();
      assert.match(
        h.channel.texts().join("\n"),
        /Check Antigravity approvals in fio setup/,
      );
      assert.ok(
        !readAgentLog(dir).some(({ method }) =>
          [
            "session/set_mode",
            "session/set_config_option",
            "session/prompt",
          ].includes(method),
        ),
      );
    } finally {
      await h.close();
    }
  });
});

function devinBot(dir: string, protocol = "devin") {
  const bot = fakeBot(
    dir,
    { approvals: { timeoutMinutes: 10 } },
    { FAKE_AGY_MODE: protocol },
  );
  const command = join(dir, "devin");
  const [node, ...args] = [bot.agent.command, ...bot.agent.args];
  writeFileSync(
    command,
    `#!/bin/sh\n[ "$1" = acp ] || exit 1\nexec ${[node, ...args]
      .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
      .join(" ")}\n`,
    { mode: 0o700 },
  );
  bot.agent.command = command;
  bot.agent.args = ["acp"];
  return bot;
}

test("permission request inherits title from preceding tool_call update when omitted", async () => {
  await withDir("fio-appr-cached-title-", async (dir) => {
    const bot = fakeBot(dir, {}, { FAKE_PERMISSION_OMIT_TITLE: "1" });
    const h = await harness(dir, bot);
    try {
      await h.channel.push("do it PERMISSION");
      const asked = await h.channel.waitFor(/Reply with the number/);
      assert.equal(asked.text, LIST);
      await h.channel.push("1");
      await h.relay.idle();
      assert.equal(h.channel.texts().at(-1), "permission: selected allow");
    } finally {
      await h.close();
    }
  });
});

test("the Devin mode file is private and missing or corrupt settings are ignored", async () => {
  await withDir("fio-devin-mode-file-", async (dir) => {
    const profiles = join(dir, "profiles");
    const file = join(profiles, "devin.json");
    assert.equal(readDevinMode(dir), undefined);
    writeDevinMode(dir, undefined);
    assert.equal(existsSync(profiles), false);
    writeDevinMode(dir, "bypass");
    assert.equal(statSync(profiles).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readDevinMode(dir), "bypass");
    writeDevinMode(dir, "smart");
    assert.equal(readDevinMode(dir), "smart");
    writeDevinMode(dir, "accept-edits");
    assert.equal(readDevinMode(dir), "accept-edits");
    for (const invalid of ["{broken", "null", '{"mode":"invalid"}']) {
      writeFileSync(file, invalid);
      assert.equal(readDevinMode(dir), undefined);
    }
    writeDevinMode(dir, undefined);
    assert.equal(existsSync(file), false);
    assert.equal(readDevinMode(dir), undefined);
  });
});

test("a Devin chat applies saved approval mode, honors bot override, and falls back when bypass is unavailable", async () => {
  await withDir("fio-devin-mode-saved-", async (dir) => {
    writeDevinMode(dir, "bypass");
    for (const override of [undefined, "smart"] as const) {
      const bot = devinBot(dir, "devin");
      bot.approvals.devinMode = override;
      const h = await harness(dir, bot);
      try {
        const start = readAgentLog(dir).length;
        await h.channel.push("hello", override ? "100" : "42");
        await h.relay.idle();
        assert.match(h.channel.texts().at(-1)!, /reply \d+ to: hello/);
        const calls = readAgentLog(dir).slice(start);
        assert.deepEqual(
          calls
            .filter(({ method }) => method === "session/set_config_option")
            .map(({ params }) => params.value),
          [override ?? "bypass"],
        );
      } finally {
        await h.close();
      }
    }
  });
  await withDir("fio-devin-bypass-fallback-", async (dir) => {
    const bot = devinBot(dir, "unavailable");
    bot.approvals.devinMode = "bypass";
    const h = await harness(dir, bot);
    try {
      await h.channel.push("PERMISSION");
      await h.relay.idle();
      assert.equal(h.channel.texts().at(-1), "permission: selected always");
      assert.doesNotMatch(h.channel.texts().join("\n"), /asks for permission/);
    } finally {
      await h.close();
    }
  });
  await withDir("fio-devin-no-smart-", async (dir) => {
    const bot = devinBot(dir, "unavailable");
    bot.approvals.devinMode = "smart";
    const h = await harness(dir, bot);
    try {
      await h.channel.push("hello");
      await h.relay.idle();
      assert.match(
        h.channel.texts().join("\n"),
        /Check Devin approvals in fio setup/,
      );
    } finally {
      await h.close();
    }
  });
});

test("scheduledPermissionModes selects bypass for Devin CLI ACP", () => {
  assert.deepEqual(
    scheduledPermissionModes({
      command: "/data/harnesses/devin/node_modules/.bin/devin",
      args: ["acp"],
      env: {},
      cwd: "/tmp",
      idleExitMinutes: 10,
    }),
    ["bypass"],
  );
});
