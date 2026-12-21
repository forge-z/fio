import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDocument } from "yaml";
import { parseConfig } from "../src/config.js";
import { telegramId } from "../src/telegram-id.js";
import {
  parseAcpArgs,
  parseTelegramUserIds,
  resolveSecretValue,
  validateEditedBotChannel,
} from "../src/setup-shared.js";

test("Telegram token identity requires a safe positive ID and a valid secret", () => {
  assert.equal(telegramId("  123:Ab_9-x  "), "123");
  assert.equal(telegramId("9007199254740991:ok"), "9007199254740991");
  for (const token of [
    undefined,
    "0:key",
    "01:key",
    "9007199254740992:key",
    "12:",
    "12:bad key",
    "12:a:b",
  ])
    assert.equal(telegramId(token), undefined);
});

test("parseTelegramUserIds accepts positive safe integers and rejects invalid inputs", () => {
  assert.deepEqual(parseTelegramUserIds(""), []);
  assert.deepEqual(parseTelegramUserIds("123, 456 789"), [123, 456, 789]);
  assert.throws(() => parseTelegramUserIds("0"), /positive numeric/);
  assert.throws(() => parseTelegramUserIds("-42"), /positive numeric/);
  assert.throws(() => parseTelegramUserIds("abc"), /positive numeric/);
  assert.throws(
    () => parseTelegramUserIds("999999999999999999999"),
    /positive numeric/,
  );
});

test("parseAcpArgs validates JSON string arrays", () => {
  assert.deepEqual(parseAcpArgs("[]"), []);
  assert.deepEqual(parseAcpArgs('["--acp","--stdio"]'), ["--acp", "--stdio"]);
  assert.throws(() => parseAcpArgs('{"a":1}'), /JSON array of strings/);
  assert.throws(() => parseAcpArgs("[1, 2]"), /JSON array of strings/);
  assert.throws(() => parseAcpArgs("not json"));
});

test("resolveSecretValue prefers pending over env", () => {
  const dir = mkdtempSync(join(tmpdir(), "fio-setup-shared-"));
  try {
    const pending = new Map([["TOKEN_A", "pending-val"]]);
    const env = { TOKEN_A: "env-val", TOKEN_B: "  env-b  " };
    assert.equal(
      resolveSecretValue(dir, "TOKEN_A", pending, env),
      "pending-val",
    );
    assert.equal(resolveSecretValue(dir, "TOKEN_B", pending, env), "env-b");
    assert.equal(resolveSecretValue(dir, "MISSING", pending, env), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateEditedBotChannel reserves the previous token when removing a gateway", () => {
  const dir = mkdtempSync(join(tmpdir(), "fio-setup-shared-"));
  try {
    const yaml = [
      "bots:",
      "  - name: alpha",
      "    channel:",
      "      type: telegram",
      "      token_env: OLD_TG_TOKEN",
      "      allowed_user_ids: [123]",
      "    agent:",
      "      command: node",
    ].join("\n");
    const previous = parseConfig(yaml, {
      baseDir: dir,
      env: { OLD_TG_TOKEN: "123:abc" },
    }).bots[0]!;
    const doc = parseDocument(yaml);
    const next = { ...previous, channel: undefined };
    validateEditedBotChannel({
      doc,
      previous,
      bot: next,
      previousUsers: undefined,
      dataDir: dir,
      value: (ref) => (ref === "OLD_TG_TOKEN" ? "123:abc" : undefined),
    });
    assert.deepEqual(doc.toJS().reserved_token_envs, ["OLD_TG_TOKEN"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateEditedBotChannel requires confirmation to switch Telegram bot identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "fio-setup-shared-"));
  try {
    const yaml = [
      "bots:",
      "  - name: alpha",
      "    channel:",
      "      type: telegram",
      "      token_env: OLD_TG_TOKEN",
      "      allowed_user_ids: [123]",
      "    agent:",
      "      command: node",
    ].join("\n");
    const previous = parseConfig(yaml, {
      baseDir: dir,
      env: { OLD_TG_TOKEN: "123:abc" },
    }).bots[0]!;
    const next = {
      ...previous,
      channel: { ...previous.channel!, tokenEnv: "NEW_TG_TOKEN" },
    };
    const lookup = (ref: string) =>
      ref === "OLD_TG_TOKEN"
        ? "123:abc"
        : ref === "NEW_TG_TOKEN"
          ? "999:xyz"
          : undefined;
    const doc = parseDocument(yaml);
    const validate = (confirmedTelegramBotId?: string) =>
      validateEditedBotChannel({
        doc,
        previous,
        bot: next,
        previousUsers: undefined,
        dataDir: dir,
        value: lookup,
        confirmedTelegramBotId,
      });
    for (const confirmation of [undefined, "888"]) {
      assert.throws(
        () => validate(confirmation),
        /identity differs or cannot be verified.*interactive setup/,
      );
    }
    assert.deepEqual(validate("999"), { target: "999", previous: "123" });
    assert.deepEqual(doc.toJS().reserved_token_envs, ["OLD_TG_TOKEN"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
