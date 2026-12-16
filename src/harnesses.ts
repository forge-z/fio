import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentEnv,
  botDefaults,
  canonicalPath,
  overlaps,
  storage,
  type BotConfig,
} from "./config.js";
import { installAgy } from "./agy.js";
type Preset = {
  label: string;
  packages: string[];
  bin: string;
  args?: string[];
  /** CLI that must sit next to the adapter; defaults to the preset ID. */
  cli?: string;
  /** Extra `npm install` flags. */
  npmFlags?: string[];
  login: string;
  hint?: string;
  legacyHint?: string;
  keys?: string[];
};

export const PRESETS: Record<string, Preset> = {
  codex: {
    label: "Codex",
    packages: [
      "@openai/codex@0.178.0",
      "@agentclientprotocol/codex-acp@2.16.1",
    ],
    bin: "codex-acp",
    login: "codex login --device-auth",
    keys: ["OPENAI_API_KEY"],
  },
  claude: {
    label: "Claude Code",
    packages: [
      "@anthropic-ai/claude-code@2.1.348",
      "@agentclientprotocol/claude-agent-acp@0.118.1",
    ],
    bin: "claude-agent-acp",
    login: "claude auth login",
    keys: ["ANTHROPIC_API_KEY"],
  },
  agy: {
    label: "Antigravity CLI",
    packages: [],
    bin: "agy",
    args: ["acp"],
    login: "agy login --no-browser",
    hint: "Open the link in your browser and paste the authorization code only in this terminal.",
  },
  gemini: {
    label: "Gemini CLI",
    packages: ["@google/gemini-cli@0.74.0"],
    bin: "gemini",
    args: ["--acp"],
    login: "gemini",
    legacyHint:
      " (select Sign in with Google, or select the API key auth method)",
    hint: "Select Sign in with Google or API key.",
    keys: ["GEMINI_API_KEY"],
  },
  opencode: {
    label: "OpenCode",
    packages: ["opencode-ai@1.19.6"],
    bin: "opencode",
    args: ["acp"],
    login: "opencode auth login",
    legacyHint: " (choose your model provider)",
    hint: "OpenCode login · Ctrl+C to cancel.\nChoose a model provider.",
  },
  copilot: {
    label: "GitHub Copilot",
    packages: ["@github/copilot@1.0.128"],
    bin: "copilot",
    args: ["--acp"],
    login: "copilot",
    legacyHint: " (use /login in the CLI)",
    hint: "Use /login in the CLI.",
    keys: ["COPILOT_GITHUB_TOKEN"],
  },
  pi: {
    label: "Pi",
    packages: ["pi-acp@0.0.36", "@earendil-works/pi-coding-agent@1.10.0"],
    bin: "pi-acp",
    login: "pi",
    legacyHint: " (use /login in the CLI and select a provider)",
    hint: "Use /login in the CLI and select a provider.",
  },
  // Fio's own adapter (packages/fio-pi-acp) on @openma/pi-acp, which
  // forwards ACP MCP servers to Pi. Exact versions; see the README.
  pimcp: {
    label: "Pi with MCP",
    packages: [
      fileURLToPath(new URL("../packages/fio-pi-acp", import.meta.url)),
    ],
    bin: "fio-pi-acp",
    cli: "pi",
    npmFlags: ["--install-links"],
    login: "pi",
    legacyHint: " (use /login in the CLI and select a provider)",
    hint: "Use /login in the CLI and select a provider.",
  },
};

// Keep Gemini and pi-acp Pi resolvable for existing bots and saved tags only.
export const NEW_PRESETS = Object.keys(PRESETS).filter(
  (id) => id !== "gemini" && id !== "pi",
);

/** Presets that run Pi and keep its state in `PI_CODING_AGENT_DIR`. */
export const isPiPreset = (id: string) => id === "pi" || id === "pimcp";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/**
 * ACP arguments for a preset installed under `prefix`. The Pi adapter always
 * gets the Pi package of its own install directory, so a Pi package in the
 * workspace, on PATH or in the environment is never loaded.
 */
export function presetArgs(id: string, prefix: string) {
  if (id === "pimcp")
    return [
      "--pi-package-dir",
      join(prefix, "node_modules", ...PI_PACKAGE.split("/")),
      "--quiet-startup",
    ];
  return [...(PRESETS[id]?.args ?? [])];
}

/** Install prefix of a managed adapter command (`<prefix>/node_modules/.bin/<bin>`). */
export const commandPrefix = (command: string) =>
  dirname(dirname(dirname(command)));

export const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

export function warnPiHttpMcp(command: unknown, hasHttp: boolean) {
  if (
    hasHttp &&
    typeof command === "string" &&
    basename(command) === PRESETS.pi.bin
  )
    console.log(
      "Warning! Pi with HTTP MCP will fail at Telegram /start and other session starts on pi-acp 0.0.36 (mcpCapabilities.http=false). Remove HTTP servers from this bot or choose a harness that supports HTTP MCP.",
    );
}

export function profilePaths(dir: string, preset: string, id: string) {
  const home = join(dir, "profiles", id);
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"),
  };
  if (preset === "claude") env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  if (preset === "codex") env.CODEX_HOME = join(home, ".codex");
  if (isPiPreset(preset)) env.PI_CODING_AGENT_DIR = join(home, ".pi/agent");
  return env;
}

export function harness(
  dataDir: string,
  id: string,
  {
    reservedPaths = [],
    configFile,
  }: { reservedPaths?: readonly string[]; configFile?: string } = {},
) {
  if (!Object.hasOwn(PRESETS, id)) throw new Error("Unknown harness.");
  const preset = PRESETS[id];
  const prefix = join(dataDir, "harnesses", id);
  const binDir = join(prefix, "node_modules", ".bin");
  const command = join(binDir, preset.bin);
  const env = Object.fromEntries(
    (preset.keys ?? []).map((key) => [key, "${" + key + "}"]),
  );
  env.PATH = binDir + ":${PATH}";
  const cli = join(binDir, preset.cli ?? id);
  function requireSafe(bots: readonly BotConfig[]) {
    if (binDir.includes(delimiter) || binDir.includes("${"))
      throw new Error(
        "Unsafe install directory. PATH contains a delimiter or variable reference.",
      );
    const root = join(canonicalPath(dataDir), "harnesses");
    const target = join(root, id);
    if (
      reservedPaths.some((path) => overlaps(path, root)) ||
      bots.some((bot) =>
        storage(bot, dataDir).some((path) => overlaps(path, root)),
      ) ||
      overlaps(canonicalPath(join(dataDir, "fio.sqlite")), root) ||
      (configFile && overlaps(canonicalPath(configFile), target))
    )
      throw new Error(
        "Workspace or data conflicts with the install directory.",
      );
    if (
      (id === "agy" &&
        lstatSync(command, { throwIfNoEntry: false })?.isSymbolicLink()) ||
      canonicalPath(prefix) !== target ||
      canonicalPath(binDir) !== join(target, "node_modules", ".bin") ||
      [command, cli].some(
        (path) => !canonicalPath(path).startsWith(target + sep),
      ) ||
      [
        "package.json",
        "package-lock.json",
        "npm-shrinkwrap.json",
        ".npmrc",
      ].some((file) =>
        lstatSync(join(prefix, file), {
          throwIfNoEntry: false,
        })?.isSymbolicLink(),
      )
    )
      throw new Error("Unsafe install directory.");
  }
  function availability(bots: readonly BotConfig[]) {
    try {
      requireSafe(bots);
    } catch {
      return "blocked";
    }
    try {
      return [command, cli].every((path) => {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      })
        ? "installed"
        : "missing";
    } catch {
      return "missing";
    }
  }
  function installed(bots: readonly BotConfig[] = []) {
    return availability(bots) === "installed";
  }
  function install(
    bots: readonly BotConfig[],
    source: NodeJS.ProcessEnv = process.env,
    verify = installed,
  ) {
    requireSafe(bots);
    mkdirSync(prefix, { recursive: true, mode: 0o700 });
    const bot = bots[0] ?? botDefaults("install", dataDir);
    // Config reservations are non-enumerable. Keep them when clearing provider env.
    const clean = agentEnv(
      {
        ...bot,
        reservedTokenEnvs: bot.reservedTokenEnvs,
        agent: { ...bot.agent, env: {} },
      },
      bots,
      source,
    );
    if (!clean.PATH)
      throw new Error("Installation failed. PATH is unavailable.");
    if (id === "agy") {
      installAgy(command, clean);
      requireSafe(bots);
      if (!verify(bots)) throw new Error("Installation failed.");
      return;
    }
    const result = spawnSync(
      "npm",
      [
        "install",
        "--prefix",
        prefix,
        "--no-audit",
        "--no-fund",
        "--save-exact",
        ...(preset.npmFlags ?? []),
        ...preset.packages,
      ],
      {
        env: clean,
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    requireSafe(bots);
    if (result.error || result.status !== 0 || !verify(bots))
      throw new Error("Installation failed.");
  }
  function login() {
    return [
      "Run these commands in Fio's terminal or container.",
      `  export PATH=${quote(binDir)}:"$PATH"`,
      "  " + preset.login,
      preset.hint,
      preset.keys?.length
        ? `Optional credential. Set ${preset.keys.join(" or ")} in the runtime environment only. Keep credentials out of YAML.`
        : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  }
  return {
    agent: { command, args: presetArgs(id, prefix), env },
    binDir,
    prefix,
    preset,
    requireSafe,
    availability,
    installed,
    install,
    login,
  };
}
