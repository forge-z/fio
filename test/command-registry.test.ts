import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMAND_REGISTRY,
  formatHelp,
  HELP_TEXT,
  isTemporaryControlCommand,
  isWhatsAppControlCommand,
  parseSlashCommand,
  telegramMenuCommands,
  WHATSAPP_HELP,
} from "../src/relay/commands.js";

test("command registry drives Telegram menu, default help, and WhatsApp help without string replacement", () => {
  assert.deepEqual(
    telegramMenuCommands().map(({ command }) => command),
    ["menu"],
  );
  assert.equal(HELP_TEXT, formatHelp("default"));
  assert.equal(WHATSAPP_HELP, formatHelp("whatsapp"));

  const complete = telegramMenuCommands("complete", true);
  assert.deepEqual(
    complete.map(({ command }) => command),
    [
      "model",
      "thinking",
      "menu",
      "start",
      "stop",
      "new",
      "remember",
      "recall",
      "forget",
      "memory",
      "crons",
      "telemetry",
      "skill",
      "status",
      "help",
    ],
  );
  assert.ok(complete.some(({ command }) => command === "skill"));
  assert.ok(!complete.some(({ command }) => command === "harness"));
  assert.ok(
    !telegramMenuCommands("complete").some(
      ({ command }) => command === "skill",
    ),
  );
  for (const { command } of complete) {
    assert.ok(
      HELP_TEXT.includes(`/${command}`),
      `HELP_TEXT missing /${command}`,
    );
    assert.ok(
      command === "menu" || WHATSAPP_HELP.includes(`/${command}`),
      `WHATSAPP_HELP missing /${command}`,
    );
  }
  assert.doesNotMatch(WHATSAPP_HELP, /\/menu\b/);
  assert.doesNotMatch(WHATSAPP_HELP, /\(Telegram\)|\(private Telegram\)/);
  assert.match(WHATSAPP_HELP, /^Private WhatsApp commands:/);
  assert.match(WHATSAPP_HELP, /\/start - show commands/);
  assert.match(WHATSAPP_HELP, /\/approve <code> <number>/);
  assert.match(WHATSAPP_HELP, /\/harness confirm <code> \| \/harness cancel/);
});

test("parseSlashCommand enforces registry names and acceptsArgs", () => {
  assert.deepEqual(parseSlashCommand("/status"), {
    name: "status",
    args: "",
    hasArgs: false,
  });
  assert.deepEqual(parseSlashCommand("/new@fio_bot"), {
    name: "new",
    args: "",
    hasArgs: false,
  });
  assert.equal(parseSlashCommand("/new extra words"), undefined);
  assert.equal(parseSlashCommand("/stop now"), undefined);
  assert.equal(parseSlashCommand("/unknown"), undefined);

  assert.deepEqual(parseSlashCommand("/model@fio_bot gpt-5"), {
    name: "model",
    args: "gpt-5",
    hasArgs: true,
  });
  assert.deepEqual(parseSlashCommand("/crons list"), {
    name: "crons",
    args: "list",
    hasArgs: true,
  });
  assert.deepEqual(parseSlashCommand("/harness"), {
    name: "harness",
    args: "",
    hasArgs: false,
  });
});

test("WhatsApp and temporary control guards match registry entries", () => {
  for (const spec of COMMAND_REGISTRY) {
    if (spec.ownerOnlyWhatsApp) {
      assert.equal(
        isWhatsAppControlCommand(`/${spec.name}`),
        true,
        `expected /${spec.name} to be a WhatsApp control command`,
      );
    }
  }
  assert.equal(isWhatsAppControlCommand("hello world"), false);
  assert.equal(isWhatsAppControlCommand("/notacommand"), false);

  assert.equal(isTemporaryControlCommand("/stop"), true);
  assert.equal(isTemporaryControlCommand("/new@bot"), true);
  assert.equal(isTemporaryControlCommand("/model reset"), true);
  assert.equal(isTemporaryControlCommand("/harness use codex"), true);
  assert.equal(isTemporaryControlCommand("/remember durable secret"), false);
});
