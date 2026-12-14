// Command line checks for Fio's Pi adapter. Fio always names the Pi
// installation with `--pi-package-dir`; without it `@openma/pi-acp` would
// search the working directory (the user's workspace), then PATH, and load
// whatever Pi it finds there in-process.

import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export class UsageError extends Error {}

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** Environment that would bypass these checks inside `@openma/pi-acp`. */
export const IGNORED_ENV = ["PI_ACP_PI_PACKAGE_DIR", "PI_ACP_TRUST_PROJECTS"];

const VALUE_FLAGS = new Set([
  "--pi-package-dir",
  "--agent-dir",
  "--model",
  "--session-dir",
]);
const SWITCHES = new Set([
  "--quiet-startup",
  "--no-delegation",
  "--version",
  "--help",
]);

/** @param {string} parent @param {string} child */
function inside(parent, child) {
  const path = relative(parent, child);
  return (
    path === "" ||
    (!path.startsWith(".." + sep) && path !== ".." && !isAbsolute(path))
  );
}

/**
 * @param {readonly string[]} argv
 * @param {{ cwd: string }} context
 * @returns {{ piPackageDir: string, argv: string[] }}
 */
export function checkArgs(argv, { cwd }) {
  /** @type {string | undefined} */
  let piPackageDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    if (SWITCHES.has(flag) && eq < 0) continue;
    if (!VALUE_FLAGS.has(flag))
      throw new UsageError(`fio-pi-acp: unsupported option ${flag}`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "" || value.startsWith("--"))
      throw new UsageError(`fio-pi-acp: ${flag} requires a value`);
    if (flag === "--pi-package-dir") {
      if (piPackageDir !== undefined)
        throw new UsageError("fio-pi-acp: --pi-package-dir given twice");
      piPackageDir = value;
    }
  }
  if (argv.includes("--version") || argv.includes("--help"))
    return { piPackageDir: piPackageDir ?? "", argv: [...argv] };
  if (piPackageDir === undefined)
    throw new UsageError("fio-pi-acp: --pi-package-dir is required");
  if (!isAbsolute(piPackageDir))
    throw new UsageError("fio-pi-acp: --pi-package-dir must be absolute");
  let real;
  try {
    real = realpathSync(piPackageDir);
  } catch {
    throw new UsageError("fio-pi-acp: --pi-package-dir does not exist");
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(real, "package.json"), "utf8"));
  } catch {
    manifest = undefined;
  }
  if (manifest?.name !== PI_PACKAGE)
    throw new UsageError(
      `fio-pi-acp: --pi-package-dir must be the ${PI_PACKAGE} package directory`,
    );
  let workspace;
  try {
    workspace = realpathSync(cwd);
  } catch {
    workspace = cwd;
  }
  if (inside(workspace, real) || inside(cwd, piPackageDir))
    throw new UsageError(
      "fio-pi-acp: --pi-package-dir must be outside the workspace",
    );
  return { piPackageDir: real, argv: [...argv] };
}
