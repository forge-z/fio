import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { botDefaults } from "../src/config.js";
import { harnessKey } from "../src/harness-selector.js";
import {
  harness,
  NEW_PRESETS,
  PRESETS,
  profilePaths,
} from "../src/harnesses.js";

const PI = "@earendil-works/pi-coding-agent";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fio-pimcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("new Pi installs use Fio's adapter with a fixed Pi package outside the workspace", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "pimcp");
  const piDir = join(dir, "harnesses", "pimcp", "node_modules", PI);
  assert.equal(
    h.agent.command,
    join(dir, "harnesses", "pimcp", "node_modules", ".bin", "fio-pi-acp"),
  );
  assert.deepEqual(h.agent.args, [
    "--pi-package-dir",
    piDir,
    "--quiet-startup",
  ]);
  assert.equal(harnessKey(h.agent), "default:pimcp");
  assert.equal(harnessKey(h.agent, dir), "default:pimcp");
  assert.equal(
    harnessKey({ ...h.agent, args: ["--pi-package-dir", "/tmp/x"] }, dir).split(
      ":",
    )[0],
    "custom",
  );
  assert.equal(
    profilePaths(dir, "pimcp", "id").PI_CODING_AGENT_DIR,
    join(dir, "profiles", "id", ".pi/agent"),
  );
  assert.ok(NEW_PRESETS.includes("pimcp"));
  assert.ok(!NEW_PRESETS.includes("pi"));
  // Existing Pi installations keep their adapter, arguments and keys.
  const legacy = harness(dir, "pi");
  assert.equal(legacy.agent.command, join(legacy.binDir, "pi-acp"));
  assert.deepEqual(legacy.agent.args, []);
  assert.equal(harnessKey(legacy.agent, dir), "default:pi");
  assert.equal(
    PRESETS.pi!.packages.join(" "),
    "pi-acp@0.0.36 @earendil-works/pi-coding-agent@1.10.0",
  );
});

test("the Pi install pins the adapter, OpenMA and Pi versions and copies Fio's package", (t) => {
  const dir = fixture(t);
  const h = harness(dir, "pimcp");
  const log = join(dir, "npm-args");
  writeFileSync(
    join(dir, "npm"),
    `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(log)}
bin="$3/node_modules/.bin"
/bin/mkdir -p "$bin"
: > "$bin/fio-pi-acp"
: > "$bin/pi"
/bin/chmod +x "$bin/fio-pi-acp" "$bin/pi"
`,
    { mode: 0o700 },
  );
  h.install([botDefaults("b", dir)], { PATH: dir });
  const args = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 3), ["install", "--prefix", h.prefix]);
  for (const flag of ["--install-links", "--save-exact"])
    assert.ok(args.includes(flag), flag);
  const local = args.find((arg) => arg.endsWith("fio-pi-acp"))!;
  assert.deepEqual(
    args.slice(3).filter((arg) => !arg.startsWith("--")),
    [local],
  );
  assert.equal(
    JSON.parse(readFileSync(join(local, "package.json"), "utf8")).name,
    "fio-pi-acp",
  );
  assert.equal(h.installed(), true);
});
