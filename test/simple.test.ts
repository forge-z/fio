import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { administer } from "../src/bots.js";
import { loadConfig } from "../src/config.js";
import { listenRestart } from "../src/restart.js";
import { withDir } from "./helpers.js";

function session(
  t: TestContext,
  file: string,
  answers: string[],
  env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" },
) {
  const old = process.env;
  process.env = env;
  t.after(() => {
    process.env = old;
  });
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const hidden: string[] = [];
  const queue = [...answers];
  async function ask(prompt: string, fallback = "") {
    logs.push(prompt + (fallback ? ` [${fallback}]` : ""));
    assert.ok(queue.length, "Missing input for: " + prompt);
    return queue.shift()! || fallback;
  }
  return administer(file, ask, async (prompt, secret) => {
    logs.push(prompt);
    assert.ok(queue.length, "Missing input for: " + prompt);
    const value = queue.shift()!;
    if (secret) hidden.push(value);
    return value;
  }).then(() => {
    assert.deepEqual(queue, []);
    return { output: logs.join("\n"), hidden };
  });
}

async function listening(t: TestContext, file: string) {
  const server = await listenRestart(
    file,
    join(dirname(file), "data"),
    async () => {},
  );
  t.after(() => server.close());
}

test("root menu lists the setup sections and vertical s; b and q are invalid there, s without changes does not restart, and section b discards", async (t) =>
  withDir("fio-simple-root-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const { output } = await session(t, file, ["2", "s", "b", "q", "s"]);
    const rootBlock = output.split("Choice")[0]!;
    assert.deepEqual(
      rootBlock.split("\n").filter((l) => /^\w+ - /.test(l)),
      [
        "1 - Harnesses",
        "2 - Bots",
        "3 - Search & extract",
        "4 - Smart Cron timeouts",
        "5 - Smart Cron corrections",
        "s - Save and restart",
      ],
    );
    assert.doesNotMatch(output, /^[bq] - (?!Back without saving)/m);
    assert.match(
      output,
      /\nBots\nNo bots yet\.\n1 - New bot\nb - Back without saving\ns - Save and back\n/,
    );
    assert.equal(output.match(/Invalid choice\./g)?.length, 2);
    assert.match(output, /Nothing to save\. Fio was not restarted\./);
    assert.ok(!existsSync(file));

    // Section b discards a draft bot without saving.
    const discard = await session(t, file, [
      "2",
      "1",
      "1",
      "draft",
      "b",
      "b",
      "s",
    ]);
    assert.match(discard.output, /b - Back without saving/);
    assert.match(discard.output, /Bot changes discarded\./);
    assert.ok(!existsSync(file));
  }));

test("Bots lists existing bots directly plus New bot, edits via same form, Enter keeps current values and legacy defaults, delete requires confirmation", async (t) =>
  withDir("fio-simple-bots-", async (dir) => {
    const file = join(dir, "fio.yaml");
    const original =
      "# keep comment\n" +
      stringify({
        bots: [
          {
            channel: {
              type: "telegram",
              allowed_user_ids: [42, 73],
            },
            agent: {
              command: "custom-acp",
              args: ["--acp"],
              cwd: "./legacy",
            },
            session: { max_turns: 17 },
          },
          {
            name: "wa-bot",
            channel: {
              type: "whatsapp_agent",
              read_receipts: false,
            },
            agent: { command: "other-acp" },
          },
        ],
      });
    writeFileSync(file, original);
    const env = {
      PATH: "/usr/bin:/bin",
      TELEGRAM_BOT_TOKEN: "123:synthetic-legacy-tg",
      WA_AGENT_TOKEN: "synthetic-legacy-wa",
    };

    await listening(t, file);
    // Bots lists both, then New/Edit/Delete. Edit bot0, reselect Telegram and
    // press Enter for the hidden token and user IDs: zero YAML diff, no backup.
    const editKeep = await session(
      t,
      file,
      ["2", "2", "1", "2", "1", "", "", "s", "s", "s"],
      env,
    );
    assert.match(
      editKeep.output,
      /\nBots\n {2}• bot0 · Telegram[^\n]*\n {2}• wa-bot · WhatsApp Agent Platform[^\n]*\n1 - New bot\n2 - Edit bot\n3 - Delete bot\nb - Back without saving\ns - Save and back\n/,
    );
    assert.match(editKeep.output, /Bot · bot0\n1 - Harness +custom ACP agent/);
    assert.match(
      editKeep.output,
      /2 - Gateway +Telegram · 42, 73\n3 - MCP +None/,
    );
    assert.doesNotMatch(editKeep.output, /Fallback|d - Delete bot/);
    assert.match(editKeep.output, /Gateway \(Enter keeps current\)/);
    assert.match(editKeep.output, /Enter keeps current/);
    assert.match(editKeep.output, /Enter keeps 42, 73/);
    assert.match(editKeep.output, /Nothing to save/);
    assert.doesNotMatch(editKeep.output, /synthetic-legacy/);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(
      readdirSync(dir).filter((n) => n.startsWith("fio.yaml.bak-")),
      [],
    );

    // Edit wa-bot: Enter keeps the gateway, and reselecting it with an empty
    // token keeps the legacy WA_AGENT_TOKEN default and read_receipts.
    const waKeep = await session(
      t,
      file,
      ["2", "2", "2", "2", "", "2", "2", "", "s", "s", "s"],
      env,
    );
    assert.match(waKeep.output, /2 - Gateway +WhatsApp Agent Platform/);
    assert.equal(readFileSync(file, "utf8"), original);

    // New bot uses the same form; Name is editable and shows Required first.
    const create = await session(
      t,
      file,
      [
        "2",
        "1",
        "1",
        "fresh",
        "2",
        "c",
        "new-acp",
        "[]",
        "3",
        "1",
        "555:synthetic-new",
        "99",
        "s",
        "s",
        "s",
      ],
      env,
    );
    assert.match(create.output, /New bot\n1 - Name +Required/);
    assert.match(create.output, /Create an account in Harnesses first/);
    assert.doesNotMatch(create.output, /Install harness/);
    assert.match(create.output, /Fio restarted\./);
    assert.doesNotMatch(create.output, /synthetic-new/);
    assert.deepEqual(create.hidden, ["555:synthetic-new"]);
    assert.equal(loadConfig(file, env).bots.length, 3);
    assert.equal(loadConfig(file, env).bots[2]!.name, "fresh");

    // Delete bot requires the exact name; a wrong name cancels without write.
    const beforeDelete = readFileSync(file, "utf8");
    const cancelDel = await session(
      t,
      file,
      ["2", "3", "2", "wrong-name", "s", "s"],
      env,
    );
    assert.match(cancelDel.output, /Deletion cancelled/);
    assert.equal(readFileSync(file, "utf8"), beforeDelete);

    // The exact name stages retirement; root s retires wa-bot and preserves
    // bot0's implicit legacy name and fresh.
    const confirmDel = await session(
      t,
      file,
      ["2", "3", "2", "wa-bot", "s", "s"],
      env,
    );
    assert.match(
      confirmDel.output,
      /wa-bot will be retired on Save and restart/,
    );
    assert.doesNotMatch(confirmDel.output, /synthetic/);
    const saved = parse(readFileSync(file, "utf8"));
    assert.deepEqual(
      saved.bots.map((b: { name: string }) => b.name),
      ["bot0", "fresh"],
    );
    assert.deepEqual(saved.bots[0].session, { max_turns: 17 });
    assert.equal(saved.retired_bots[0].name, "wa-bot");
    assert.match(readFileSync(file, "utf8"), /^# keep comment/);
  }));
