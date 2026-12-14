import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { openSync, closeSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
    import {main} from "./src/main.ts";
    Object.defineProperty(process.stdin, "isTTY", {value:true});
    await main(["setup","--config",process.argv[1]]);
  `,
        file,
      ]
    : ["src/main.ts", "setup", "--config", file];
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", ...args], {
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
