import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  openSync,
  closeSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// CI builds before tests; developers can still run source-only targeted tests.
const built = process.env.FIO_TEST_COMPILED_CLI === "1";
const mainUrl = new URL(
  built ? "../dist/main.js" : "../src/main.ts",
  import.meta.url,
);
const main = fileURLToPath(mainUrl);
if (built && !existsSync(main)) {
  throw new Error("Build Fio before running compiled CLI tests.");
}
const cliLoader = built ? [] : ["--import", import.meta.resolve("tsx")];
export const cliArgs = [...cliLoader, main];

// Use the CLI's actual readline loop with deterministic input, including EOF.
export function setupCli(
  dir: string,
  input: string,
  env: NodeJS.ProcessEnv,
  interactive = false,
  dataDir = dir,
  file = join(dir, "fio.yaml"),
) {
  writeFileSync(join(dir, "input"), input);
  const stdio = ["input", "output", "errors"].map((name, i) =>
    openSync(join(dir, name), i ? "w" : "r"),
  );
  const args = interactive
    ? [
        "--input-type=module",
        "-e",
        `
    import {main} from ${JSON.stringify(mainUrl.href)};
    Object.defineProperty(process.stdin, "isTTY", {value:true});
    await main(["setup","--config",process.argv[1]]);
  `,
        file,
      ]
    : [main, "setup", "--config", file];
  try {
    const result = spawnSync(process.execPath, [...cliLoader, ...args], {
      env: { ...env, FIO_DATA_DIR: dataDir },
      stdio,
      timeout: 8000,
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      stdout: readFileSync(join(dir, "output"), "utf8"),
      stderr: readFileSync(join(dir, "errors"), "utf8"),
    };
  } finally {
    stdio.forEach((fd) => closeSync(fd));
  }
}
