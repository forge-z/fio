// Executor CLI bridge: `executor mcp --host https://api.executor.sh` serves the
// signed-in host's MCP endpoint over stdio. Each bot+connection keeps its own
// sign-in under a fresh per-login profile id referenced in fio.yaml, so the
// spawned CLI can never pick up an ambient sign-in, token or data directory.
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { McpExecutorConfig } from "./config.js";
import { McpCredentialError } from "./agents/mcp.js";
import { SessionSetupError } from "./agents/options.js";
import { withSetupTerminal } from "./setup-input.js";

export const EXECUTOR_CLOUD_HOST = "https://api.executor.sh";
const ENV_BIN = "/usr/bin/env";
const SIGNIN_FILE = "fio-signin.json";
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;

export type ExecutorServerConfig = McpExecutorConfig;

export interface ExecutorRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ExecutorRun {
  (
    command: string,
    args: string[],
    options: { env: Record<string, string>; interactive?: boolean },
  ): ExecutorRunResult;
}

export interface ExecutorCliOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  run?: ExecutorRun;
  fetchImpl?: typeof fetch;
}

export class ExecutorCliError extends Error {}

/** `<dataDir>/executor-cli/profiles/<bot>/<connection>` */
export function executorProfileRoot(
  dataDir: string,
  bot: string,
  connection: string,
) {
  return join(dataDir, "executor-cli", "profiles", bot, connection);
}

/**
 * The sign-in directory for one login attempt. Rows without a `profile` id
 * resolve to a `_unsigned` path that can never hold a valid marker, so a
 * skipped or failed login stays unavailable instead of guessing.
 */
export function executorProfileDir(
  dataDir: string,
  bot: string,
  connection: string,
  profile?: string,
) {
  return join(
    executorProfileRoot(dataDir, bot, connection),
    profile ?? "_unsigned",
  );
}

/** A fresh opaque profile id; written to fio.yaml only after a verified login. */
export function newProfileId() {
  return randomBytes(9).toString("hex");
}

export function executorInstallBinary(dataDir: string) {
  return join(dataDir, "executor-cli", "package", "executor");
}

export function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolve `executor` on PATH or check an explicit path. */
export function resolveExecutorCommand(command: string, pathEnv = "") {
  if (command.includes("/")) return executable(command) ? command : undefined;
  for (const dir of pathEnv.split(delimiter))
    if (dir && executable(join(dir, command))) return join(dir, command);
}

export function signInState(profileDir: string, connection: string) {
  try {
    const data = JSON.parse(
      readFileSync(join(profileDir, SIGNIN_FILE), "utf8"),
    ) as { host?: unknown; connection?: unknown };
    return data.host === EXECUTOR_CLOUD_HOST && data.connection === connection;
  } catch {
    return false;
  }
}

export function markSignedIn(profileDir: string, connection: string) {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(profileDir, SIGNIN_FILE),
    JSON.stringify({
      host: EXECUTOR_CLOUD_HOST,
      connection,
      at: new Date().toISOString(),
    }) + "\n",
    { mode: 0o600 },
  );
}

/**
 * The complete environment the CLI sees. Ambient sign-ins live under HOME and
 * XDG state/config; ambient tokens in EXECUTOR_* variables. All are replaced.
 * An empty EXECUTOR_API_KEY/EXECUTOR_ACCESS_TOKEN masks inherited values.
 */
export function executorEnv(profileDir: string, pathEnv?: string) {
  return {
    HOME: profileDir,
    PATH: pathEnv || DEFAULT_PATH,
    XDG_STATE_HOME: join(profileDir, ".local", "state"),
    XDG_CONFIG_HOME: join(profileDir, ".config"),
    XDG_DATA_HOME: join(profileDir, ".local", "share"),
    EXECUTOR_DATA_DIR: join(profileDir, "data"),
    EXECUTOR_HOST: EXECUTOR_CLOUD_HOST,
    EXECUTOR_API_KEY: "",
    EXECUTOR_ACCESS_TOKEN: "",
  };
}

/**
 * `/usr/bin/env -i` plus explicit assignments makes the spawned environment
 * authoritative: even a client that merges spec env over its own defaults can
 * only pass exactly these variables to the CLI.
 */
export function executorMcpSpec(
  server: ExecutorServerConfig,
  env: NodeJS.ProcessEnv,
): acp.McpServer {
  const vars = executorEnv(server.profileDir, env.PATH);
  const command =
    resolveExecutorCommand(server.command, env.PATH) ?? server.command;
  return {
    name: server.name,
    command: ENV_BIN,
    args: [
      "-i",
      ...Object.entries(vars).map(([name, value]) => `${name}=${value}`),
      command,
      "mcp",
      "--host",
      EXECUTOR_CLOUD_HOST,
    ],
    env: Object.entries(vars).map(([name, value]) => ({ name, value })),
  };
}

/** Refuse to start the bridge without the CLI or this bot's saved sign-in. */
export function executorReady(
  server: ExecutorServerConfig,
  env: NodeJS.ProcessEnv,
) {
  if (!resolveExecutorCommand(server.command, env.PATH))
    throw new SessionSetupError(
      "Executor CLI unavailable. Check this bot's MCP settings.",
    );
  if (!signInState(server.profileDir, server.connection))
    throw new McpCredentialError(
      "MCP credential unavailable. Check this bot's MCP settings.",
    );
}

const defaultRun: ExecutorRun = (command, args, { env, interactive }) => {
  const probe = () =>
    spawnSync(command, args, {
      env,
      encoding: "utf8",
      stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
    });
  let result: ReturnType<typeof probe> | undefined;
  if (interactive) withSetupTerminal(() => void (result = probe()));
  else result = probe();
  return {
    status: result?.status ?? 1,
    stdout: result?.stdout ?? "",
    stderr: result?.stderr ?? "",
  };
};

export interface ExecutorSignInResult {
  ok: boolean;
  /** What the verified sign-in actually reached, for a mismatch report. */
  reported?: string;
}

/**
 * Device-code login plus a `whoami` verification: the JSON must name the
 * explicit cloud host and a scoped `connection` grant for exactly this
 * connection name. Runs in a fresh private profile with only the isolated
 * environment, so a failed or wrong sign-in can never disturb saved ones.
 */
export function executorSignIn(
  command: string,
  profileDir: string,
  connection: string,
  options: ExecutorCliOptions = {},
): ExecutorSignInResult {
  const run = options.run ?? defaultRun;
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  chmodSync(profileDir, 0o700);
  const env = executorEnv(profileDir, options.env?.PATH ?? process.env.PATH);
  const login = run(command, ["login", "--host", EXECUTOR_CLOUD_HOST], {
    env,
    interactive: true,
  });
  if (login.status !== 0) return { ok: false };
  const who = run(command, ["whoami", "--host", EXECUTOR_CLOUD_HOST], { env });
  if (who.status !== 0) return { ok: false };
  let data: { host?: unknown; access?: { kind?: unknown; name?: unknown } };
  try {
    data = JSON.parse(who.stdout);
  } catch {
    return { ok: false };
  }
  if (data?.host !== EXECUTOR_CLOUD_HOST)
    return {
      ok: false,
      reported:
        typeof data?.host === "string" ? `host ${data.host}` : "another host",
    };
  const access = data.access;
  if (!access || access.kind !== "connection") return { ok: false };
  if (access.name !== connection)
    return {
      ok: false,
      reported:
        typeof access.name === "string"
          ? `connection '${access.name}'`
          : "a different connection",
    };
  markSignedIn(profileDir, connection);
  return { ok: true };
}

/** Bounded download: refuse an oversized response before buffering it all. */
async function fetchBytes(fetchImpl: typeof fetch, url: string) {
  const response = await fetchImpl(url);
  if (!response.ok)
    throw new ExecutorCliError(
      `The Executor CLI download failed (${response.status}).`,
    );
  if (!response.body)
    throw new ExecutorCliError("The Executor CLI download had no body.");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > MAX_PACKAGE_BYTES)
      throw new ExecutorCliError("The Executor CLI download is too large.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Optional private install: download the official Linux build the installer
 * ships, verify it against the release SHA256SUMS, extract it with the system
 * tar inside a private staging directory on the target filesystem, verify
 * `executor --version` reports exactly the fetched release, then swap it in.
 * A failed step leaves any working install untouched.
 */
export async function installExecutorCli(options: ExecutorCliOptions = {}) {
  const { dataDir } = options;
  if (!dataDir) throw new ExecutorCliError("No data directory configured.");
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64"))
    throw new ExecutorCliError(
      "The private Executor CLI install supports Linux x64 and ARM64 only.",
    );
  const fetchImpl = options.fetchImpl ?? fetch;
  const text = async (url: string) => {
    const response = await fetchImpl(url);
    if (!response.ok)
      throw new ExecutorCliError(
        `The Executor CLI metadata download failed (${response.status}).`,
      );
    return response.text();
  };
  const tags = JSON.parse(
    await text("https://registry.npmjs.org/-/package/executor/dist-tags"),
  ) as { beta?: string; latest?: string };
  const version = tags.beta ?? tags.latest;
  if (!version)
    throw new ExecutorCliError("Could not resolve the Executor CLI release.");
  const file = `executor-${version}-linux-${arch}.tgz`;
  const base = `https://github.com/UsefulSoftwareCo/executor/releases/download/executor@${version}`;
  const sums = await text(`${base}/SHA256SUMS`);
  const line = sums
    .split("\n")
    .find((row) => row.trim().replace(/^\S+\s+\.?\/?/, "") === file);
  const sha256 = line?.trim().split(/\s+/)[0];
  if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256))
    throw new ExecutorCliError(
      "Could not verify the Executor CLI checksum list.",
    );
  const bytes = await fetchBytes(fetchImpl, `${base}/${file}`);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256.toLowerCase())
    throw new ExecutorCliError(
      "The Executor CLI checksum does not match SHA256SUMS.",
    );
  const run = options.run ?? defaultRun;
  const root = join(dataDir, "executor-cli");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(root, "staging-"));
  try {
    const archive = join(staging, file);
    writeFileSync(archive, bytes, { mode: 0o600 });
    const untar = spawnSync("tar", ["-xzf", archive, "-C", staging]);
    if (untar.status !== 0)
      throw new ExecutorCliError(
        "The Executor CLI archive could not be extracted.",
      );
    const candidate = join(staging, "package", "executor");
    chmodSync(candidate, 0o700);
    const env = executorEnv(staging, options.env?.PATH ?? process.env.PATH);
    const report = run(candidate, ["--version"], { env });
    if (report.status !== 0 || report.stdout.trim() !== `executor v${version}`)
      throw new ExecutorCliError(
        "The installed Executor CLI reports a different version than the verified release.",
      );
    const target = join(root, "package");
    const previous = existsSync(target)
      ? join(root, `package-prev-${randomBytes(4).toString("hex")}`)
      : undefined;
    if (previous) renameSync(target, previous);
    try {
      renameSync(join(staging, "package"), target);
    } catch (error) {
      if (previous) renameSync(previous, target);
      throw error;
    }
    if (previous) rmSync(previous, { recursive: true, force: true });
    return join(target, "executor");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
