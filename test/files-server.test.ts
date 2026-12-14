import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgeKey, fileServerSpec } from "../src/files/server.js";
import { localTranscriber } from "../src/files/transcribe.js";

test("the stdio bridge has an empty environment and a single-use login", () => {
  const login = bridgeKey();
  assert.equal(login.accept(Buffer.alloc(31)), false);
  assert.equal(login.accept(Buffer.alloc(32)), false);
  assert.ok(login.accept(Buffer.from(login.hex, "hex")));
  assert.ok(!login.accept(Buffer.from(login.hex, "hex")));
  const spec = fileServerSpec(["script.js"], "endpoint", login.hex);
  assert.deepEqual(spec, {
    name: "fio-files",
    command: "/usr/bin/env",
    args: ["-i", process.execPath, "script.js", "endpoint", login.hex],
    env: [],
  });
});

test("voice transcription is opt-in and requires an absolute local executable", () => {
  assert.equal(localTranscriber(undefined), undefined);
  assert.equal(localTranscriber("run --shell"), undefined);
  assert.equal(typeof localTranscriber("/opt/local/voice"), "function");
});
