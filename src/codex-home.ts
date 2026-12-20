import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export function ensureCodexHome(env: Record<string, string>, cwd = ".") {
  if (env.CODEX_HOME)
    mkdirSync(resolve(cwd, env.CODEX_HOME), { recursive: true, mode: 0o700 });
}
