#!/usr/bin/env node
// Fio's ACP adapter for Pi. Runs `@openma/pi-acp` (Apache-2.0, unmodified)
// on the Pi installation named by `--pi-package-dir`, with:
// - an approval gate in front of every MCP tool call (lib/gate.js);
// - "Deny"-like options sent as reject kinds, and cancelled, failed or
//   invalid permission answers turned into the reject option
//   (lib/permissions.js);
// - no Pi lookup in the workspace, PATH or environment (lib/settings.js).

import { guardPermissions } from "./lib/permissions.js";
import { installGate } from "./lib/host.js";
import { checkArgs, IGNORED_ENV, UsageError } from "./lib/settings.js";

const ADAPTER = "@openma/pi-acp";

/** @param {string} message */
const fail = (message) => process.stderr.write(`${message}\n`);

/** @param {string[]} argv */
async function main(argv) {
  for (const name of IGNORED_ENV) delete process.env[name];
  let checked;
  try {
    checked = checkArgs(argv, { cwd: process.cwd() });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    fail(error.message);
    process.exitCode = 2;
    return;
  }
  /** @type {any} */
  const openma = await import(ADAPTER);
  if (argv.includes("--version")) {
    console.log(`fio-pi-acp 0.1.0 (${openma.PACKAGE_NAME} ${openma.VERSION})`);
    return;
  }
  if (argv.includes("--help")) {
    console.log(
      "Usage: fio-pi-acp --pi-package-dir <absolute Pi package dir> [--quiet-startup] [--agent-dir <dir>] [--model <id>] [--session-dir <dir>] [--no-delegation]",
    );
    return;
  }
  const settings = openma.resolveSettings(checked.argv);
  settings.trustProjects = false;
  try {
    await openma.loadPiHost({ explicit: checked.piPackageDir });
    installGate(openma.piSdk);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const server = openma.serve({
    settings,
    stream: guardPermissions(openma.stdioStream()),
  });
  let shuttingDown = false;
  const shutdown = (/** @type {number} */ code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.agent
      .dispose()
      .catch(() => undefined)
      .finally(() => process.exit(code));
  };
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdout.on("error", () => shutdown(0));
  process.on("SIGINT", () => shutdown(130));
  process.on("SIGTERM", () => shutdown(143));
  await server.closed;
  shutdown(0);
}

main(process.argv.slice(2)).catch((error) => {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
