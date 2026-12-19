import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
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
import { installDevin } from "./devin.js";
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
  agy: {
    label: "Antigravity CLI",
    packages: [],
    bin: "agy",
    args: ["acp"],
    login: "agy login --no-browser",
    hint: "Open the link in your browser and paste the authorization code only in this terminal.",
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
  devin: {
    label: "Devin CLI",
    packages: [],
    bin: "devin",
    args: ["acp"],
    login: "devin auth login",
    hint: "Follow the browser prompt, or run devin auth login --force-manual-token-flow over SSH.",
    keys: ["WINDSURF_API_KEY"],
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
  opencode: {
    label: "OpenCode",
    packages: ["opencode-ai@1.19.6"],
    bin: "opencode",
    args: ["acp"],
    login: "opencode auth login",
    legacyHint: " (choose your model provider)",
    hint: "OpenCode login · Ctrl+C to cancel.\nChoose a model provider.",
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

export const comparePresetLabels = (a: string, b: string) =>
  PRESETS[a].label.localeCompare(PRESETS[b].label);

// Keep Gemini and pi-acp Pi resolvable for existing bots and saved tags only.
export const NEW_PRESETS = Object.keys(PRESETS)
  .filter((id) => id !== "gemini" && id !== "pi")
  .sort(comparePresetLabels);

/** Presets that run Pi and keep its state in `PI_CODING_AGENT_DIR`. */
export const isPiPreset = (id: string) => id === "pi" || id === "pimcp";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function newerVersion(latest: string, installed: string) {
  const [core, pre] = installed.split("-", 2);
  const next = latest.split(".").map(Number);
  const current = core.split(".").map(Number);
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== current[i]) return next[i] > current[i];
  }
  return !!pre;
}

type PackageUpdate = { name: string; current: string; latest: string };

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
      ((id === "agy" || id === "devin") &&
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
  const registryPackages = preset.packages
    .filter((spec) => stableVersion.test(spec.slice(spec.lastIndexOf("@") + 1)))
    .map((spec) => spec.slice(0, spec.lastIndexOf("@")));
  function packageVersion(name: string) {
    const relative = join("node_modules", name, "package.json");
    const manifest = join(prefix, relative);
    if (
      canonicalPath(manifest) !== join(canonicalPath(prefix), relative) ||
      !lstatSync(manifest).isFile()
    )
      throw new Error("Unsafe package manifest.");
    const { version } = JSON.parse(readFileSync(manifest, "utf8")) as {
      version?: unknown;
    };
    if (
      typeof version !== "string" ||
      !stableVersion.test(version.split("-", 1)[0]) ||
      !/^[\d.]+(?:-[\da-z.-]+)?$/i.test(version)
    )
      throw new Error("Unknown installed package version.");
    return version;
  }
  async function checkUpdates(
    bots: readonly BotConfig[],
    signal?: AbortSignal,
  ) {
    if (!installed(bots)) throw new Error("Harness is unavailable.");
    if (!registryPackages.length) return undefined;
    const requests = registryPackages.map((name) => ({
      name,
      current: packageVersion(name),
    }));
    const timeout = AbortSignal.timeout(10_000);
    const versions = await Promise.all(
      requests.map(async ({ name, current }) => {
        const response = await fetch(
          `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
          { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
        );
        if (!response.ok) throw new Error("Registry lookup failed.");
        const { version: latest } = (await response.json()) as {
          version?: string;
        };
        if (typeof latest !== "string" || !stableVersion.test(latest))
          throw new Error("Invalid latest release version.");
        return { name, current, latest };
      }),
    );
    return versions.filter(({ latest, current }) =>
      newerVersion(latest, current),
    );
  }
  function install(
    bots: readonly BotConfig[],
    source: NodeJS.ProcessEnv = process.env,
    verify = installed,
    packages = preset.packages,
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
    if (id === "devin") {
      installDevin(command, clean);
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
        ...packages,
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
  function update(
    bots: readonly BotConfig[],
    updates: readonly PackageUpdate[],
  ) {
    if (
      !installed(bots) ||
      updates.some(
        ({ name, current, latest }) =>
          !registryPackages.includes(name) ||
          !stableVersion.test(latest) ||
          packageVersion(name) !== current ||
          !newerVersion(latest, current),
      )
    )
      throw new Error("Installation changed. Check for updates again.");
    if (!updates.length) return;
    install(
      bots,
      process.env,
      () =>
        installed(bots) &&
        updates.every(({ name, latest }) => packageVersion(name) === latest),
      updates.map(({ name, latest }) => `${name}@${latest}`),
    );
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
    checkUpdates,
    update,
    login,
  };
}
