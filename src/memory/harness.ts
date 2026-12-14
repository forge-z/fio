import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { canonicalPath, overlaps, type BotConfig } from "../config.js";

export function memoryHarness(
  bot: BotConfig,
  env: Record<string, string>,
): ((prompt: string, signal: AbortSignal) => Promise<string>) | undefined {
  const cli = join(dirname(bot.agent.command), "pi");
  const { command, args } = bot.agent;
  if (!isAbsolute(command) || basename(command) !== "pi-acp" || args.length)
    return;
  try {
    const workspace = canonicalPath(bot.agent.cwd);
    for (const path of [command, cli]) {
      if (overlaps(workspace, path) || overlaps(workspace, canonicalPath(path)))
        return;
      if (!statSync(path).isFile()) return;
      accessSync(path, constants.X_OK);
    }
  } catch {
    return;
  }
  const filtered: Record<string, string> = { PI_SKIP_VERSION_CHECK: "1" };
  for (const key of [
    "PATH",
    "HOME",
    "PI_CODING_AGENT_DIR",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
  ])
    if (env[key] !== undefined) filtered[key] = env[key];
  return async (prompt, signal) => {
    if (signal.aborted) throw new Error("Memory harness failed.");
    const cwd = mkdtempSync(join(tmpdir(), "fio-memory-"));
    try {
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(
          cli,
          [
            "--no-tools",
            "--no-extensions",
            "--no-skills",
            "--no-prompt-templates",
            "--no-context-files",
            "--no-session",
            "--print",
          ],
          {
            cwd,
            env: filtered,
            stdio: ["pipe", "pipe", "ignore"],
            detached: true,
          },
        );
        const chunks: Buffer[] = [];
        let failed = false;
        const fail = () => {
          if (failed) return;
          failed = true;
          if (child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }
        };
        let bytes = 0;
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 65536) fail();
          else chunks.push(chunk);
        });
        child.on("error", fail);
        child.stdin.on("error", fail);
        child.stdout.on("error", fail);
        const timeout = setTimeout(fail, 30_000);
        signal.addEventListener("abort", fail, { once: true });
        child.on("close", (code) => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", fail);
          if (failed || code !== 0) reject(new Error("Memory harness failed."));
          else resolve(Buffer.concat(chunks).toString());
        });
        child.stdin.end(prompt);
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}
