import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { canonicalPath, overlaps, type BotConfig } from "../config.js";

import {
  completed,
  invocation,
  supportsClaudeReview,
  supportsCodexReview,
  type Provider,
} from "./reviewer.js";

const adapters = new Map<string, Provider>([
  ["pi-acp", "pi"],
  ["codex-acp", "codex"],
  ["claude-agent-acp", "claude"],
]);

const reviewProviders = new Map<string, Provider>([
  ["pi", "pi"],
  ["codex", "codex"],
  ["claude", "claude"],
]);

export function resolveMemoryHarness(
  bot: BotConfig,
  env: Record<string, string>,
) {
  const agent = { ...bot.agent };
  const { command, args } = agent;
  const selected = bot.memoryReview;
  if (selected === "off") return { reason: "disabled in bot setup." };
  const provider = selected
    ? reviewProviders.get(basename(selected))
    : adapters.get(basename(command));
  if (
    !provider ||
    !isAbsolute(selected ?? command) ||
    (!selected && args.length)
  )
    return { reason: "the chat launcher is not supported in Auto mode." };
  if (selected) {
    agent.model = undefined;
    agent.effort = undefined;
  }
  if (provider === "claude" && !supportsClaudeReview(agent, env))
    return {
      reason:
        "Claude review requires a configured Anthropic API key and compatible provider settings.",
    };
  if (provider === "codex" && !supportsCodexReview(agent, env))
    return {
      reason:
        "Codex review requires CLI profile login without API keys or custom routing.",
    };
  if (
    provider !== "pi" &&
    agent.model &&
    !/^[a-z0-9][a-z0-9._:/-]*$/i.test(agent.model)
  )
    return { reason: "the configured model name is not supported." };
  const cli = selected ?? join(dirname(command), provider);
  // CLI login can live in its own profile, never expose an entire HOME.
  const codexHome =
    provider === "codex"
      ? (env.CODEX_HOME ?? (env.HOME && join(env.HOME, ".codex")))
      : undefined;
  const profile = codexHome;
  function safeProfile() {
    // ACP may route via config.toml even though review ignores it. Refuse
    // the file without reading it, including if it appeared after setup.
    return (
      !codexHome ||
      !["config.toml", "AGENTS.md", "AGENTS.override.md"].some((name) =>
        lstatSync(join(codexHome, name), { throwIfNoEntry: false }),
      )
    );
  }
  try {
    const workspace = canonicalPath(agent.cwd);
    const temp = canonicalPath(tmpdir());
    if (overlaps(workspace, temp) && temp.startsWith(workspace))
      return {
        reason: "the review temp directory must be outside the bot workspace.",
      };
    if (
      (profile &&
        (!isAbsolute(profile) ||
          (env.HOME && canonicalPath(profile) === canonicalPath(env.HOME)) ||
          overlaps(workspace, canonicalPath(profile)))) ||
      !safeProfile()
    )
      return {
        reason:
          "the Codex profile must be separate from HOME and the workspace, without config.toml or global instructions.",
      };
    for (const path of selected ? [cli] : [command, cli]) {
      if (overlaps(workspace, path) || overlaps(workspace, canonicalPath(path)))
        return {
          reason:
            "the reviewer and its executable must be outside the bot workspace.",
        };
      if (!statSync(path).isFile())
        return { reason: "the review executable is not a regular file." };
      accessSync(path, constants.X_OK);
    }
  } catch {
    return {
      reason: "the review executable or profile is missing or inaccessible.",
    };
  }
  const run = async (prompt: string, signal: AbortSignal) => {
    if (signal.aborted || !safeProfile())
      throw new Error("Memory harness failed.");
    const cwd = mkdtempSync(join(tmpdir(), "fio-memory-"));
    try {
      return await new Promise<string>((resolve, reject) => {
        const options = invocation(provider, agent, env, cwd, profile);
        if (!options) throw new Error("Memory harness failed.");
        const child = spawn(cli, options.args, {
          cwd,
          env: options.env,
          stdio: ["pipe", "pipe", "ignore"],
          detached: true,
        });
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
          if (!failed && code === 0) {
            try {
              const output = completed(
                provider,
                Buffer.concat(chunks).toString(),
              );
              if (output !== undefined) return resolve(output);
            } catch {
              /* Discard malformed events and potentially private diagnostics. */
            }
          }
          reject(new Error("Memory harness failed."));
        });
        child.stdin.end(prompt);
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
  return {
    run: Object.assign(run, { rank: provider === "pi" ? undefined : run }),
  };
}
