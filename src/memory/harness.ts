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
import { ensureCodexHome } from "../codex-home.js";
import { canonicalPath, overlaps, type BotConfig } from "../config.js";

import {
  completed,
  invocation,
  ReviewFailure,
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
      throw new ReviewFailure("configuration");
    const cwd = mkdtempSync(join(tmpdir(), "fio-memory-"));
    try {
      return await new Promise<string>((resolve, reject) => {
        const options = invocation(provider, agent, env, cwd, profile);
        if (!options) throw new ReviewFailure("configuration");
        try {
          ensureCodexHome(options.env, cwd);
        } catch {
          throw new ReviewFailure("launch");
        }
        const child = spawn(cli, options.args, {
          cwd,
          env: options.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        const chunks: Buffer[] = [];
        let failed: ReviewFailure | undefined;
        const fail = (reason: ReviewFailure) => {
          if (failed) return;
          failed = reason;
          if (child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }
        };
        const ioFailure = () => fail(new ReviewFailure("launch"));
        const abort = () => fail(new ReviewFailure("timeout"));
        const diagnostics: Buffer[] = [];
        let diagnosticBytes = 0;
        child.stderr.on("data", (chunk: Buffer) => {
          const kept = chunk.subarray(0, 4096 - diagnosticBytes);
          if (!kept.length) return;
          diagnostics.push(kept);
          diagnosticBytes += kept.length;
        });
        let bytes = 0;
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 65536) fail(new ReviewFailure("limit"));
          else chunks.push(chunk);
        });
        child.on("error", ioFailure);
        child.stdin.on("error", ioFailure);
        child.stdout.on("error", ioFailure);
        child.stderr.on("error", ioFailure);
        const timeout = setTimeout(abort, 30_000);
        signal.addEventListener("abort", abort, { once: true });
        child.on("close", (code) => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          if (failed) return reject(failed);
          if (
            code !== 0 &&
            /\b(?:no api key (?:found|configured)|not authenticated|not logged in|authentication failed)\b/i.test(
              Buffer.concat(diagnostics).toString(),
            )
          )
            return reject(new ReviewFailure("authentication"));
          if (code === 0) {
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
          reject(new ReviewFailure(code === 0 ? "output" : "execution"));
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
