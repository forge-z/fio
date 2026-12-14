import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalPath, overlaps } from "../config.js";
import { requestRestart } from "../restart.js";
import { setupInput } from "../setup-input.js";
import { readWeb, saveWeb } from "./config.js";
import { webMenu, type WebSettings } from "./menu.js";

export { webMenu, type WebSettings };

export function checkWebPath(file: string, dataDir: string) {
  if (overlaps(canonicalPath(file), join(canonicalPath(dataDir), "web.json")))
    throw new Error("Config path overlaps web settings.");
}

export async function setupWeb(
  file: string,
  args: string[] = [],
): Promise<void> {
  if (
    args.length &&
    !(
      args.length === 2 &&
      args[0] === "--config" &&
      args[1] &&
      !args[1].startsWith("--")
    )
  )
    throw new Error("Usage: fio setup web [--config fio.yaml]");
  const dataDir = resolve(dirname(file), process.env.FIO_DATA_DIR ?? "data");
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new Error(
      "Use an interactive terminal to configure search and extraction.",
    );
  checkWebPath(file, dataDir);
  const input = setupInput();
  try {
    if (!stdin.isRaw) throw new Error("Cannot hide input.");
    const initial = readWeb(dataDir);
    const next = await webMenu(initial, process.env, input.read, console.log);
    if (!next || JSON.stringify(next) === JSON.stringify(initial))
      console.log("Nothing to save. Fio was not restarted.");
    else {
      saveWeb(dataDir, next);
      console.log("Saved search and extraction settings.");
      if (!existsSync(file)) {
        console.log("No fio.yaml yet, so Fio was not restarted.");
        return;
      }
      try {
        await requestRestart(file, dataDir);
      } catch {
        throw new Error(
          "Restart could not be confirmed. Check the matching fio run and its logs.",
        );
      }
      console.log("Fio restarted.");
    }
  } finally {
    input.close();
  }
}
