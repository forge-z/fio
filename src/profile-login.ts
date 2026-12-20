import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureCodexHome } from "./codex-home.js";
import type { inspectConfig } from "./config.js";
import { inDirectory } from "./files/workspace.js";
import { PRESETS } from "./harnesses.js";
import { OpenCodeGoError, publishAuth, readAuth } from "./opencode-auth.js";
import {
  profileIndexVersion,
  resolveDefaultProfile,
  resolveProfile,
  withRegistryLock,
} from "./profiles.js";

export { OpenCodeGoError };

type Status = ReturnType<typeof inspectConfig>;
export const STATUS_TIMEOUT_MS = 1500;

export function requireLoginTerminal(hint = "") {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(("Login requires an interactive terminal. " + hint).trim());
}

export function loginProfile(
  status: Status,
  name: string,
  expectedId?: string,
  expectedPreset?: string,
  requireCurrent?: () => void,
): void {
  // Keep the lock callback synchronous through the provider's exit.
  withRegistryLock(status.dataDir, () => {
    requireCurrent?.();
    const { binDir, preset, env } = resolveProfile(status, name);
    if (
      (expectedId && env.FIO_PROFILE !== expectedId) ||
      (expectedPreset && preset !== expectedPreset)
    )
      throw new Error("Profile changed. Retry login.");
    requireLoginTerminal();
    const { login, hint } = PRESETS[preset];
    const [cli, ...args] = login.split(" ");
    if (hint) console.log(hint);
    if (preset === "codex") ensureCodexHome(env, env.HOME);
    const result = spawnSync(join(binDir, cli), args, {
      env,
      cwd: env.HOME,
      shell: false,
      stdio: "inherit",
    });
    if (result.error) throw new Error("Could not start login.");
    if (result.signal)
      throw new Error(`Login interrupted by ${result.signal}.`);
    if (result.status !== 0)
      throw new Error(`Login failed with exit code ${result.status}.`);
  });
}

export async function openCodeGo(
  status: Status,
  name: string,
  id: string,
  read: (
    prompt: string,
    secret: boolean,
    choices?: string[],
  ) => Promise<string>,
  requireCurrent: () => void,
) {
  const profiles = join(status.dataDir, "profiles");
  const home = join(profiles, id);
  const data = join(home, ".local/share");
  const identities = new Map<string, string>();
  function checkDirectory(path: string, dir: string) {
    const { dev, ino, uid, mode } = statSync(dir, { bigint: true });
    if (Number(uid) !== process.getuid?.() || (mode & 0o022n) !== 0n)
      throw new OpenCodeGoError();
    const identity = dev + ":" + ino;
    if (identities.has(path) && identities.get(path) !== identity)
      throw new OpenCodeGoError();
    identities.set(path, identity);
  }
  // Only create descendants of an existing, still registered home.
  let indexVersion: string | undefined;
  function destination<T>(create: boolean, run: (dir: string) => T) {
    try {
      inDirectory(status.dataDir, false, (dir) =>
        checkDirectory(status.dataDir, dir),
      );
      inDirectory(profiles, false, (dir) => {
        checkDirectory(profiles, dir);
        const current = profileIndexVersion(join(dir, "index.json"), "go");
        if (indexVersion && current !== indexVersion)
          throw new OpenCodeGoError();
        indexVersion = current;
      });
      const current = resolveProfile(status, name);
      const { env } = current;
      if (
        current.preset !== "opencode" ||
        current.name !== name ||
        env.FIO_PROFILE !== id ||
        env.HOME !== home ||
        env.XDG_DATA_HOME !== data
      )
        throw new OpenCodeGoError();
      let parent = home;
      for (const part of [".local", "share", "opencode"]) {
        const exists = inDirectory(parent, false, (dir) => {
          checkDirectory(parent, dir);
          const next = join(dir, part);
          if (!lstatSync(next, { throwIfNoEntry: false })) {
            if (identities.has(join(parent, part))) throw new OpenCodeGoError();
            if (!create) return false;
            mkdirSync(next, 0o700);
          }
          return true;
        });
        if (!exists) return;
        parent = join(parent, part);
      }
      return inDirectory(parent, false, (dir) => {
        checkDirectory(parent, dir);
        return run(dir);
      });
    } catch {
      throw new OpenCodeGoError();
    }
  }
  const existing = destination(false, readAuth);
  if (existing) {
    const confirm = await read(
      "Update auth.json for OpenCode Go and keep a private backup? Type yes to confirm: ",
      false,
      ["yes", "no"],
    );
    if (confirm !== "yes") return;
    if (
      existing.replace &&
      (await read(
        "Replace the existing OpenCode Go credential? Type replace to confirm: ",
        false,
        ["replace", "no"],
      )) !== "replace"
    )
      return;
  }
  const key = await read(
    "OpenCode Go API key (hidden, Enter to cancel): ",
    true,
  );
  if (!key) return;
  requireCurrent();
  withRegistryLock(status.dataDir, () =>
    destination(true, (dir) =>
      publishAuth(dir, existing, key, () => {
        requireCurrent();
        destination(false, () => {});
      }),
    ),
  );
  console.log("OpenCode Go API key saved locally, not validated.");
}

type Output = { code: number; stdout: string; stderr: string };

function probe(
  file: string,
  args: string[],
  env: Record<string, string>,
  deadline: number,
  cwd = env.HOME,
) {
  return new Promise<Output | undefined>((resolve) => {
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    const timer = setTimeout(stop, deadline - performance.now());
    let size = 0;
    const buffers: { stdout: Buffer[]; stderr: Buffer[] } = {
      stdout: [],
      stderr: [],
    };
    function stop() {
      clearTimeout(timer);
      // A provider wrapper can exit while descendants still hold its pipes.
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(undefined);
    }
    child.once("error", stop);
    for (const key of ["stdout", "stderr"] as const) {
      child[key].once("error", stop);
      child[key].on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16384) return stop();
        buffers[key].push(chunk);
      });
    }
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(
        code === 0 || code === 1
          ? {
              code,
              stdout: Buffer.concat(buffers.stdout).toString().trim(),
              stderr: Buffer.concat(buffers.stderr).toString().trim(),
            }
          : undefined,
      );
    });
  });
}

export async function probeStatus(
  binDir: string,
  preset: string,
  env: Record<string, string>,
  deadline: number,
  cwd = env.HOME,
): Promise<string | undefined> {
  if (preset !== "claude" && preset !== "codex") return;
  const args = preset === "claude" ? ["auth", "status"] : ["login", "status"];
  if (performance.now() >= deadline) return;
  if (preset === "codex") ensureCodexHome(env, cwd);
  const result = await probe(join(binDir, preset), args, env, deadline, cwd);
  if (!result) return;
  const { code, stdout, stderr } = result;
  if (preset === "claude") {
    if (stderr) return;
    const loggedIn = JSON.parse(stdout)?.loggedIn;
    if (loggedIn === false) return "Signed out";
    if (loggedIn === true && code === 0) return "Signed in";
    return;
  }
  if (stdout && stderr) return;
  const line = stdout || stderr;
  if (line === "Not logged in") return "Signed out";
  if (
    code === 0 &&
    /^Logged in using (?:ChatGPT|an API key(?: - \S+)?)$/.test(line)
  )
    return "Signed in";
}

export async function profileStatus(
  status: Status,
  name: string,
  deadline = performance.now() + STATUS_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    const { binDir, preset, env } = resolveProfile(status, name);
    return await probeStatus(binDir, preset, env, deadline);
  } catch {
    // Status is optional. Do not surface provider output or parser diagnostics.
    return;
  }
}

export async function defaultProfileStatus(
  status: Status,
  preset: string,
  deadline = performance.now() + STATUS_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    if (preset !== "claude" && preset !== "codex") return;
    const { binDir, env } = resolveDefaultProfile(status, preset);
    return await probeStatus(binDir, preset, env, deadline);
  } catch {
    // Status is optional. Do not surface provider output or parser diagnostics.
    return;
  }
}
