import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  refreshGuard,
  newRef,
  readSecret,
  saveSecrets,
} from "../src/secrets.js";
import { TSX, withDir } from "./helpers.js";

function fixture(dir: string, expires = 0) {
  const ref = newRef("login", "bot");
  const credential = {
    type: "custom-oauth",
    bot: "bot",
    name: "docs",
    resource: "https://tools.example/docs",
    issuer: "https://login.example",
    tokenEndpoint: "https://login.example/token",
    clientId: "public",
    grantBinding: "synthetic-binding",
    refresh: "synthetic-old",
    access: "synthetic-valid",
    expires,
  };
  saveSecrets(dir, new Map([[ref, JSON.stringify(credential)]]));
  const run = async (role: "relay" | "cli" | "crash" | "disconnect") => {
    const script = fileURLToPath(
      new URL("./fixtures/oauth-refresh-process.ts", import.meta.url),
    );
    const child = spawn(
      process.execPath,
      ["--import", TSX, script, dir, ref, role],
      {
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 12_000,
        env: { HOME: dir, FIO_DATA_DIR: dir, TMPDIR: dir },
      },
    );
    const [code] = await once(child, "exit");
    assert.equal(code, role === "crash" ? 17 : 0, role);
  };
  return { ref, run };
}

async function until(path: string) {
  for (let i = 0; i < 500; i++) {
    if (existsSync(path)) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting for " + path);
}

for (const mode of ["expired", "preventive"])
  test(`a relay and CLI in separate Node processes share one rotating refresh (${mode})`, () =>
    withDir("fio-procs-", async (dir) => {
      const { ref, run } = fixture(
        dir,
        mode === "expired" ? 0 : Date.now() + 120_000,
      );
      const relay = run("relay");
      await until(join(dir, "posts"));
      const cli = run("cli");
      try {
        await until(join(dir, "contending"));
      } finally {
        writeFileSync(join(dir, "release"), "");
        await Promise.all([relay, cli]);
      }
      assert.equal(readFileSync(join(dir, "posts"), "utf8"), "synthetic-old\n");
      assert.equal(readFileSync(join(dir, "health"), "utf8"), "connected");
      assert.equal(
        JSON.parse(readSecret(dir, ref)!).refresh,
        "synthetic-rotated",
      );
    }));

for (const outcome of ["crash", "disconnect"] as const)
  test(`a fresh process cannot replay an ambiguous POST after a ${outcome}`, () =>
    withDir("fio-crash-", async (dir) => {
      const { ref, run } = fixture(dir);
      await run(outcome);
      const privateDir = join(dir, "credentials");
      const markers = readdirSync(privateDir).filter((file) => file !== ref);
      assert.equal(markers.length, 1);
      const marker = join(privateDir, markers[0]);
      assert.equal(statSync(marker).mode & 0o777, 0o600);
      assert.doesNotMatch(
        markers[0] + readFileSync(marker, "utf8"),
        /synthetic/,
      );
      // Even a long-abandoned reservation is unsafe to take over.
      utimesSync(marker, 1, 1);
      await run("cli");
      assert.equal(readFileSync(join(dir, "posts"), "utf8"), "synthetic-old\n");
      assert.equal(readFileSync(join(dir, "health"), "utf8"), "signin");
    }));

test("a reservation unlinked between open and fstat is read again by path", (t) =>
  withDir("fio-race-", async (dir) => {
    const { ref } = fixture(dir);
    const guard = refreshGuard(dir, ref);
    const key = "a".repeat(64);
    const release = guard.reserve(key)!;
    const original = fs.fstatSync;
    let calls = 0;
    const hook = t.mock.method(fs, "fstatSync", (fd: number) => {
      if (++calls === 1) {
        release();
        guard.reserve(key)!("denied");
      }
      return original(fd);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(guard.state(key), "denied");
      assert.equal(calls, 2);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  }));
