import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseAcpArgs,
  parseTelegramUserIds,
  resolveSecretValue,
} from "../src/setup-shared.js";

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
