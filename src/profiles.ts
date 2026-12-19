// Menu flow inspired by pi-bot scripts/setup-model.mjs (MIT, Copyright 2026 ForgeZ).
import { spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdirSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readAntigravityMode, writeAntigravityMode } from "./agy.js";
import { readDevinMode, writeDevinMode } from "./devin.js";
import {
  agentEnv,
  botDefaults,
  canonicalPath,
  configPath,
  overlaps,
  storage,
  type BotConfig,
  type inspectConfig,
} from "./config.js";
import {
  commitUninstalls,
  prepareUninstall,
  profileInUse,
  type UninstallPlan,
} from "./harness-uninstall.js";
import { matchesHarnessAgent } from "./harness-selector.js";
import {
  comparePresetLabels,
  harness,
  PRESETS,
  NEW_PRESETS,
  profilePaths,
  quote,
} from "./harnesses.js";
import {
  defaultProfileStatus,
  loginProfile,
  openCodeGo,
  OpenCodeGoError,
  requireLoginTerminal,
  profileStatus,
  STATUS_TIMEOUT_MS,
} from "./profile-login.js";
import { SECTION_END, sectionAction } from "./setup-menu.js";
import { setupInput, withSetupTerminal } from "./setup-input.js";
import { webVariables } from "./web/config.js";

type Profile = { name: string; preset: string; id: string };
type DefaultAlias = { name: string; preset: string; default: true };
type IndexEntry = Profile | DefaultAlias;
const isDefaultAlias = (p: IndexEntry): p is DefaultAlias =>
  "default" in p && p.default === true;
type Status = ReturnType<typeof inspectConfig>;
const validName = /^[a-z0-9][a-z0-9 _.-]{0,47}$/i;
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const rootOf = (dir: string) => join(dir, "profiles");

type ProfileScope = {
  configFile?: string;
  reservedPaths?: readonly string[];
};

// Lock the common data directory even before the first index exists. flock
// stays on the shared open file description after the helper exits, until
// closeSync or process exit. Replacing the index cannot release the lock.
export function withRegistryLock(dir: string, commit: () => void) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const result = spawnSync(
      "/usr/bin/python3",
      [
        "-IBS",
        "-c",
        "import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
      ],
      { env: {}, stdio: ["ignore", "ignore", "ignore", fd] },
    );
    if (result.error || result.status !== 0)
      throw new Error("Profiles locked or locking unavailable. Reopen setup.");
    commit();
  } finally {
    closeSync(fd);
  }
}

export function profileIndexVersion(file: string, use: "read" | "save" | "go") {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat && use !== "go") return;
  if (
    !stat?.isFile() ||
    stat.nlink !== 1n ||
    (use !== "read" &&
      (Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n) !== 0n))
  )
    throw new Error("Unsafe profile index.");
  return [stat.dev, stat.ino, stat.ctimeNs].join(":");
}

const indexReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function stageIndex(index: string, bytes: Buffer, suffix = ".tmp") {
  const tmp = join(dirname(index), randomUUID() + suffix);
  const fd = openSync(tmp, "wx", 0o600);
  let staged: BigIntStats;
  try {
    writeFileSync(fd, bytes);
    staged = fstatSync(fd, { bigint: true });
  } finally {
    closeSync(fd);
  }

  function verify(path: string) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (
      !stat?.isFile() ||
      stat.dev !== staged.dev ||
      stat.ino !== staged.ino ||
      (path === tmp && stat.ctimeNs !== staged.ctimeNs) ||
      stat.nlink !== 1n ||
      Number(stat.uid) !== process.getuid?.() ||
      (stat.mode & 0o7777n) !== 0o600n ||
      stat.size !== BigInt(bytes.length) ||
      !readFileSync(path, { flag: indexReadFlags }).equals(bytes)
    )
      throw new Error("Staged profile index changed.");
    const version = profileIndexVersion(path, "save");
    if (version !== [stat.dev, stat.ino, stat.ctimeNs].join(":"))
      throw new Error("Staged profile index changed.");
    return version;
  }

  let retain = false;
  function discard() {
    if (retain) return;
    try {
      verify(tmp);
      unlinkSync(tmp);
    } catch {
      // Leave an uncertain entry alone. Never mask a failed restoration.
    }
  }

  return {
    tmp,
    verify,
    discard,
    retain: () => {
      retain = true;
    },
  };
}

function publishIndex(
  index: string,
  staged: ReturnType<typeof stageIndex>,
  restore?: ReturnType<typeof stageIndex>,
) {
  restore?.verify(restore.tmp);
  staged.verify(staged.tmp);
  renameSync(staged.tmp, index);
  try {
    const version = staged.verify(index);
    restore?.discard();
    return version;
  } catch (error) {
    // Quarantine what actually landed without following it. Restore the
    // exact previous bytes only into a vacant name, before binary rollback.
    const rejected = index + ".rejected-" + randomUUID();
    try {
      if (lstatSync(index, { throwIfNoEntry: false }))
        renameSync(index, rejected);
      if (restore) {
        restore.verify(restore.tmp);
        linkSync(restore.tmp, index);
        unlinkSync(restore.tmp);
        restore.verify(index);
      }
    } catch (cause) {
      restore?.retain();
      throw new Error(
        "Could not restore profile index. Check " + (restore?.tmp ?? index),
        { cause },
      );
    }
    throw error;
  }
}

function registryEntries(
  dir: string,
  bots: readonly BotConfig[],
  status?: ProfileScope,
  use: "read" | "save" = "read",
): IndexEntry[] {
  const root = rootOf(dir);
  const target = join(canonicalPath(dir), "profiles");
  const file = join(root, "index.json");
  const paths = [
    ...bots.flatMap((bot) => storage(bot, dir)),
    ...(status?.reservedPaths ?? []),
    canonicalPath(join(dir, "fio.sqlite")),
  ];
  if (status?.configFile) paths.push(canonicalPath(status.configFile));
  if (
    canonicalPath(root) !== target ||
    paths.some((path) => overlaps(path, target))
  )
    throw new Error("Unsafe profile directory.");
  if (!profileIndexVersion(file, use)) return [];
  let rows: IndexEntry[];
  try {
    rows = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Invalid profile index.");
  }
  const isValidEntry = (p: unknown): p is IndexEntry => {
    if (!p || typeof p !== "object") return false;
    const row = p as Record<string, unknown>;
    if (
      typeof row.name !== "string" ||
      !validName.test(row.name) ||
      typeof row.preset !== "string" ||
      !Object.hasOwn(PRESETS, row.preset)
    )
      return false;
    if (row.default === true) return !("id" in row);
    return (
      !("default" in row) && typeof row.id === "string" && validId.test(row.id)
    );
  };
  if (
    !Array.isArray(rows) ||
    rows.some((p) => !isValidEntry(p)) ||
    new Set(rows.map((p) => p.name.toLowerCase())).size !== rows.length
  )
    throw new Error("Invalid profile index.");
  const named = rows.filter((p): p is Profile => !isDefaultAlias(p));
  const defaults = rows.filter(isDefaultAlias);
  if (
    new Set(named.map((p) => p.id)).size !== named.length ||
    new Set(defaults.map((p) => p.preset)).size !== defaults.length
  )
    throw new Error("Invalid profile index.");
  return rows;
}

function registry(
  dir: string,
  bots: readonly BotConfig[],
  status?: ProfileScope,
  use: "read" | "save" = "read",
) {
  return registryEntries(dir, bots, status, use).filter(
    (p): p is Profile => !isDefaultAlias(p),
  );
}

function account(dir: string, p: Profile) {
  const h = harness(dir, p.preset);
  const env = profilePaths(dir, p.preset, p.id);
  const home = env.HOME;
  const expected = join(canonicalPath(dir), "profiles", p.id);
  for (const path of Object.values(env)) {
    if (canonicalPath(path) !== expected + path.slice(home.length))
      throw new Error("Unsafe profile path.");
  }
  env.FIO_PROFILE = p.id;
  env.PATH = h.agent.env.PATH;
  return { name: p.name, preset: p.preset, agent: { ...h.agent, env } };
}

export function isolateProfileEnv(bot: BotConfig, env: Record<string, string>) {
  const id = bot.agent.env.FIO_PROFILE;
  if (id === undefined) return env;
  const dir = resolve(bot.agent.command, "../../../../..");
  const preset = Object.keys(PRESETS).find(
    (key) => harness(dir, key).agent.command === bot.agent.command,
  );
  if (!preset || !validId.test(id)) throw new Error("Invalid managed profile.");
  const expected = account(dir, { name: bot.name, preset, id }).agent.env;
  // Never fall back to the process account when a reserved variable is filtered.
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(expected)) {
    if (
      key === "PATH"
        ? !env.PATH?.startsWith(harness(dir, preset).binDir + ":")
        : env[key] !== value
    )
      throw new Error("Missing or overridden profile environment.");
    clean[key] = env[key];
  }
  for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TZ"])
    if (env[key] !== undefined) clean[key] = env[key];
  return clean;
}

export function resolveProfile(status: Status, name: string) {
  const { dataDir: dir, bots } = status;
  const profile = registry(dir, bots, status).find(
    (p) => p.name.toLowerCase() === name.toLowerCase(),
  );
  if (!profile)
    throw new Error("Unknown named profile. Check Harnesses in fio setup.");
  const h = harness(dir, profile.preset, status);
  if (!h.installed(bots))
    throw new Error("Missing or unsafe harness installation.");
  const bot = {
    ...botDefaults("login", dir),
    reservedTokenEnvs: bots[0]?.reservedTokenEnvs ?? status.reservedTokenEnvs,
  };
  // There may be shared web keys even before the first bot/config exists.
  if (!bots.length && !bot.reservedTokenEnvs)
    bot.reservedTokenEnvs = Object.keys(process.env).filter(
      webVariables(process.env, dir),
    );
  Object.assign(bot.agent, account(dir, profile).agent);
  const env = agentEnv(bot, bots);
  if (!lstatSync(env.HOME, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Missing profile home.");
  return { name: profile.name, preset: profile.preset, binDir: h.binDir, env };
}

export function resolveDefaultProfile(status: Status, preset: string) {
  if (!Object.hasOwn(PRESETS, preset))
    throw new Error("Unknown harness preset.");
  const { dataDir: dir, bots } = status;
  const h = harness(dir, preset, status);
  if (!h.installed(bots))
    throw new Error("Missing or unsafe harness installation.");
  const bot = {
    ...botDefaults("login", dir),
    reservedTokenEnvs: bots[0]?.reservedTokenEnvs ?? status.reservedTokenEnvs,
  };
  if (!bots.length && !bot.reservedTokenEnvs)
    bot.reservedTokenEnvs = Object.keys(process.env).filter(
      webVariables(process.env, dir),
    );
  Object.assign(bot.agent, h.agent);
  const env = agentEnv(bot, bots);
  if (
    env.HOME &&
    !lstatSync(env.HOME, { throwIfNoEntry: false })?.isDirectory()
  )
    throw new Error("Missing profile home.");
  return { preset, binDir: h.binDir, env };
}

export function listProfiles(
  dir: string,
  bots: readonly BotConfig[],
  status?: ProfileScope,
) {
  const entries = registryEntries(dir, bots, status);
  const named: Array<{
    name: string;
    preset: string;
    agent: ReturnType<typeof harness>["agent"];
    alias?: string;
  }> = entries
    .filter((p): p is Profile => !isDefaultAlias(p))
    .filter((p) => harness(dir, p.preset, status).installed(bots))
    .map((p) => account(dir, p));
  const aliases = new Map(
    entries.filter(isDefaultAlias).map((p) => [p.preset, p.name]),
  );
  for (const key of Object.keys(PRESETS)) {
    const h = harness(dir, key, status);
    if (h.installed(bots)) {
      const alias = aliases.get(key);
      named.push({
        name: alias ?? h.preset.label + " (default account)",
        preset: key,
        agent: h.agent,
        ...(alias ? { alias } : {}),
      });
    }
  }
  return named;
}

export function matchProfile(
  profiles: ReturnType<typeof listProfiles>,
  command: unknown,
  id: unknown,
) {
  return profiles.find(
    (p) => p.agent.command === command && p.agent.env.FIO_PROFILE === id,
  );
}

export function selectedProfile(
  bot: BotConfig,
  bots: readonly BotConfig[],
  dataDir?: string,
) {
  if (!dataDir) return;
  const { command, env } = bot.agent;
  try {
    const profile = matchProfile(
      listProfiles(dataDir, bots),
      command,
      env.FIO_PROFILE,
    );
    if (profile)
      return {
        preset: profile.preset,
        name: env.FIO_PROFILE ? profile.name : undefined,
      };
  } catch {
    // An unavailable or unsafe registry must never supply a login command.
  }
}

export function managedDefaults(status: Status, installed: string[]) {
  return new Set(
    installed.filter((id) => {
      const { agent } = harness(status.dataDir, id, status);
      return status.bots.some((bot) => matchesHarnessAgent(agent, bot.agent));
    }),
  );
}

type Input = {
  ask: ReturnType<typeof setupInput>["ask"];
  read?: ReturnType<typeof setupInput>["read"];
  discardPaste?: () => Promise<void>;
  signal?: AbortSignal;
};

async function confirmProfileChange(
  io: Input,
  label: string,
  choices: string[],
  fallback?: string,
) {
  if (!io.read || !process.stdout.isTTY) return io.ask(label, fallback);
  try {
    const prompt = label + (fallback ? " [" + fallback + "]" : "");
    return await io.read(prompt + ": ", false, false, { choices, fresh: true });
  } finally {
    await io.discardPaste?.();
  }
}

async function signInProfile(
  status: Status,
  profile: Profile,
  io: Input,
  requireCurrent: () => void,
  menu = false,
) {
  const { name, id, preset } = profile;
  if (preset === "opencode") {
    requireLoginTerminal();
    console.log(
      "1 - OpenCode Go (hidden API key in Fio)\n2 - Native OpenCode login (other providers)\nb - Cancel",
    );
    const method = await io.ask("OpenCode login method", undefined, menu);
    if (method === "1") {
      try {
        requireCurrent();
        const { read } = io;
        if (!read) throw new Error("A private terminal is required.");
        return await openCodeGo(
          status,
          name,
          id,
          (prompt, secret, choices) =>
            read(prompt, secret, menu, choices ? { choices } : undefined),
          requireCurrent,
        );
      } finally {
        await io.discardPaste?.();
      }
    }
    if (method !== "2") return;
  }
  withSetupTerminal(
    () => loginProfile(status, name, id, preset, requireCurrent),
    menu,
  );
}

function profileDraft(status: Status) {
  const { dataDir: dir, bots } = status;
  function configDigest() {
    const file = status.configFile;
    if (!file) return;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("Unsafe config file.");
    return hash("sha256", readFileSync(file));
  }
  const initialConfig = configDigest();
  const index = join(rootOf(dir), "index.json");
  let version = profileIndexVersion(index, "read");
  const originalEntries = registryEntries(dir, bots, status);
  const original = originalEntries.filter(
    (p): p is Profile => !isDefaultAlias(p),
  );
  const draft = [...original];
  const originalAliases = new Map(
    originalEntries.filter(isDefaultAlias).map((p) => [p.preset, p.name]),
  );
  const draftAliases = new Map(originalAliases);
  const serializeEntries = (
    profiles: readonly Profile[],
    aliases: ReadonlyMap<string, string>,
  ): IndexEntry[] => [
    ...profiles,
    ...[...aliases.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([preset, name]) => ({ name, preset, default: true as const })),
  ];
  const installed = Object.keys(PRESETS)
    .filter((id) => harness(dir, id, status).installed(bots))
    .sort(comparePresetLabels);
  const removals = new Map<string, UninstallPlan>();
  const saved = new Map(original.map((p) => [p.id, p]));
  const defaultInUse = managedDefaults(status, installed);
  function requireConfigCurrent(strict = true) {
    if (
      strict &&
      status.configFile &&
      lstatSync(status.configFile + ".lock", { throwIfNoEntry: false })
    )
      throw new Error("Config locked. Try again later.");
    // Setup can wait at the main menu after parsing the storage reservations.
    if (
      configDigest() !== initialConfig ||
      (strict && initialConfig !== status.configDigest)
    )
      throw new Error("Config changed. Reopen setup.");
  }
  function requireCurrent(strict = false, use: "read" | "save" = "read") {
    requireConfigCurrent(strict);
    if (
      JSON.stringify(registryEntries(dir, bots, status, use)) !==
        JSON.stringify(serializeEntries(original, originalAliases)) ||
      profileIndexVersion(index, use) !== version
    )
      throw new Error("Profiles changed. Reopen setup.");
  }
  async function askTag(
    io: Input,
    preset: string,
    source?: Profile,
    immediate = false,
    sourceAliasPreset?: string,
  ) {
    const reserved = immediate ? [...original, ...draft] : draft;
    const aliasPool = immediate
      ? [...originalAliases.entries(), ...draftAliases.entries()]
      : [...draftAliases.entries()];
    const taken = (tag: string) =>
      reserved.some(
        (p) => p !== source && p.name.toLowerCase() === tag.toLowerCase(),
      ) ||
      aliasPool.some(
        ([aliasPreset, aliasName]) =>
          aliasPreset !== sourceAliasPreset &&
          aliasName.toLowerCase() === tag.toLowerCase(),
      );
    const first =
      !reserved.some((p) => p.preset === preset) && !defaultInUse.has(preset);
    const fallback =
      source?.name ??
      (sourceAliasPreset ? draftAliases.get(sourceAliasPreset) : undefined) ??
      (first && !taken(preset) ? preset : undefined);
    console.log("Selected " + PRESETS[preset].label);
    console.log(
      fallback ? "Enter keeps " + fallback + "." : "Enter a unique tag.",
    );
    if (immediate)
      console.log(
        "The tag installs the CLI if needed and saves this account now." +
          (process.stdin.isTTY && process.stdout.isTTY
            ? " Login starts next."
            : ""),
      );
    console.log("/b - Cancel");
    for (;;) {
      const input = (await io.ask("Account tag", fallback)).trim();
      if (input.toLowerCase() === "/b") return;
      const name = input || fallback;
      if (name && validName.test(name) && !taken(name)) return name;
      console.log(
        "Use a unique tag (1–48 characters). Start with a letter or digit. Spaces, dots, underscores and hyphens are allowed.",
      );
    }
  }
  function finish(value: string, forLogin = false) {
    if (value.toLowerCase() !== "b") save(draft, removals, forLogin);
  }
  function save(
    next: Profile[],
    plans: Map<string, UninstallPlan>,
    forLogin: boolean,
    nextAliases: ReadonlyMap<string, string> = draftAliases,
    strict = forLogin,
  ) {
    const cleanedAliases = new Map(
      [...nextAliases.entries()].filter(([preset]) => !plans.has(preset)),
    );
    const nextEntries = serializeEntries(next, cleanedAliases);
    const changed =
      JSON.stringify(serializeEntries(original, originalAliases)) !==
      JSON.stringify(nextEntries);
    if (!changed && !plans.size) return;
    const recheck = () =>
      requireCurrent(strict || plans.size > 0, changed ? "save" : "read");
    recheck();
    if (forLogin) requireLoginTerminal();
    for (const [id, plan] of plans) {
      if (next.some((p) => p.preset === id)) throw new Error("Harness in use.");
      plan.requireCurrent();
    }
    const added = next.filter((p) => !saved.has(p.id));
    for (const p of added) {
      const h = harness(dir, p.preset, status);
      h.requireSafe(bots);
      if (!h.installed(bots)) {
        if (forLogin)
          throw new Error("Missing or unsafe harness installation.");
        h.install(bots);
      }
    }
    // Installation may have taken time or run package scripts.
    withRegistryLock(dir, () => {
      recheck();
      for (const p of original) {
        if (
          !next.some((item) => item.id === p.id) &&
          profileInUse(status, p.id)
        )
          throw new Error(
            "Profile in use or configuration unsafe. Check bot bindings.",
          );
      }
      for (const plan of plans.values()) plan.requireCurrent();
      const root = rootOf(dir);
      let staged: ReturnType<typeof stageIndex> | undefined;
      let restore: ReturnType<typeof stageIndex> | undefined;
      try {
        if (changed) {
          mkdirSync(root, { recursive: true, mode: 0o700 });
          for (const p of added)
            mkdirSync(account(dir, p).agent.env.HOME, { mode: 0o700 });
          staged = stageIndex(
            index,
            Buffer.from(JSON.stringify(nextEntries) + "\n"),
          );
          if (version)
            restore = stageIndex(
              index,
              readFileSync(index, { flag: indexReadFlags }),
              ".restore",
            );
        }
        commitUninstalls(plans.values(), () => {
          recheck();
          if (staged) version = publishIndex(index, staged, restore);
        });
      } catch (error) {
        staged?.discard();
        restore?.discard();
        throw error;
      }
    });
    if (changed && !forLogin)
      for (const { name } of added)
        console.log("Sign in with: " + loginHint(name));
  }
  function loginHint(name: string) {
    const file = status.configFile;
    const option =
      file && file !== configPath([], process.env, process.cwd())
        ? " --config " + quote(file)
        : "";
    return "fio login " + (name.includes(" ") ? quote(name) : name) + option;
  }
  function changed() {
    return (
      removals.size > 0 ||
      JSON.stringify(serializeEntries(original, originalAliases)) !==
        JSON.stringify(serializeEntries(draft, draftAliases))
    );
  }
  /** Snapshot the staged edits; the returned function discards later ones. */
  function snapshot() {
    const accounts = [...draft];
    const aliases = new Map(draftAliases);
    const plans = new Map(removals);
    const known = new Set(original.map((p) => p.id));
    return () => {
      // Keep accounts published immediately, and drop immediately uninstalled ones.
      // Removals staged before this visit stay staged.
      const kept = accounts.filter((p) => saved.has(p.id));
      for (const p of original)
        if (!known.has(p.id) && !kept.some((k) => k.id === p.id)) kept.push(p);
      draft.splice(0, draft.length, ...kept);
      draftAliases.clear();
      for (const [preset, name] of aliases)
        if (installed.includes(preset) || originalAliases.has(preset))
          draftAliases.set(preset, name);
      removals.clear();
      for (const [preset, plan] of plans)
        if (installed.includes(preset)) removals.set(preset, plan);
    };
  }
  function commit() {
    if (!changed()) return;
    save(draft, removals, false);
    // Published: the draft is the new baseline, so a retry neither repeats nor fails.
    for (const preset of removals.keys()) {
      draftAliases.delete(preset);
      if (installed.includes(preset))
        installed.splice(installed.indexOf(preset), 1);
    }
    removals.clear();
    original.splice(0, original.length, ...draft);
    originalAliases.clear();
    for (const [preset, name] of draftAliases)
      originalAliases.set(preset, name);
    saved.clear();
    for (const p of draft) saved.set(p.id, p);
  }
  async function addForLogin(io: Input, preset: string) {
    const name = await askTag(io, preset);
    if (!name) return;
    console.log(
      `New ${PRESETS[preset].label} account · ${name}\nUses a fresh home. Old logins stay separate.`,
    );
    console.log("b - Cancel\ns - Save and sign in");
    if (sectionAction(await io.ask("Choice")) !== "save") return;
    const profile = { preset, name, id: randomUUID() };
    draft.push(profile);
    finish("s", true);
    return { profile };
  }
  return {
    original,
    draft,
    originalAliases,
    draftAliases,
    installed,
    saved,
    defaultInUse,
    removals,
    askTag,
    finish,
    save,
    addForLogin,
    requireCurrent,
    requireConfigCurrent,
    loginHint,
    changed,
    snapshot,
    commit,
  };
}

export type HarnessDraft = ReturnType<typeof profileDraft>;
/** One staged harness draft per setup session; root s commits it. */
export const harnessDraft = (status: Status): HarnessDraft =>
  profileDraft(status);

export async function loginCommand(status: Status, name: string) {
  const { original, installed, addForLogin, requireConfigCurrent } =
    profileDraft(status);
  // Match a saved tag exactly. Never redirect a bare preset to another tag.
  const preset = name.toLowerCase();
  const match = original.find((p) => p.name.toLowerCase() === preset);
  if (match) {
    if (match.preset !== preset && installed.includes(preset))
      throw new Error(
        "Ambiguous tag and harness. Rename the tag in fio setup > Harnesses, then run fio login <tag>.",
      );
    if (match.preset !== "opencode")
      return loginProfile(
        status,
        match.name,
        match.id,
        match.preset,
        requireConfigCurrent,
      );
    requireLoginTerminal();
    const io = setupInput();
    try {
      return await signInProfile(status, match, io, requireConfigCurrent);
    } finally {
      io.close();
    }
  }
  if (!installed.includes(preset))
    throw new Error("Unknown named profile. Check Harnesses in fio setup.");
  const accounts = original.filter((p) => p.preset === preset);
  if (accounts.length)
    throw new Error(
      `Use fio login <tag> for ${PRESETS[preset].label}. Saved tags: ${accounts.map((p) => p.name).join(", ")}.`,
    );
  if (preset === "gemini")
    throw new Error("Unknown named profile. Check Harnesses in fio setup.");
  console.log(`${PRESETS[preset].label} · installed, no named account`);
  requireLoginTerminal("Use fio setup > Harnesses > 2 - Add account.");
  const io = setupInput();
  try {
    console.log("1 - Add account\nb - Cancel");
    if ((await io.ask("Choice")) !== "1") return;
    const added = await addForLogin(io, preset);
    if (added)
      await signInProfile(status, added.profile, io, requireConfigCurrent);
  } finally {
    io.close();
  }
}

/** Harnesses section: s keeps staged edits for root s, b discards this visit's. */
export async function profileMenu(
  io: Input,
  status: Status,
  edit: HarnessDraft = profileDraft(status),
): Promise<"save" | "back"> {
  const { dataDir: dir, bots } = status;
  const restore = edit.snapshot();
  const {
    original,
    draft,
    originalAliases,
    draftAliases,
    installed,
    saved,
    defaultInUse,
    removals,
  } = edit;
  const labels = new Map<string, string | undefined>();
  const defaultLabels = new Map<string, string | undefined>();
  // Two checks at a time share one deadline for the entire menu visit.
  const deadline = performance.now() + STATUS_TIMEOUT_MS;
  const tasks: Array<() => Promise<void>> = [
    ...original
      .filter((p) => p.preset === "claude" || p.preset === "codex")
      .map((p) => async () => {
        labels.set(p.id, await profileStatus(status, p.name, deadline));
      }),
    ...installed
      .filter((id) => id === "claude" || id === "codex")
      .map((id) => async () => {
        defaultLabels.set(id, await defaultProfileStatus(status, id, deadline));
      }),
  ];
  const pending = tasks.values();
  async function checkProfiles() {
    for (const task of pending) {
      if (performance.now() >= deadline) break;
      await task();
    }
  }
  await Promise.all([checkProfiles(), checkProfiles()]);
  const defaultSignedIn = (id: string) =>
    !removals.has(id) && defaultLabels.get(id) === "Signed in";
  const hasDefaultAccount = (id: string) =>
    defaultInUse.has(id) || defaultSignedIn(id);
  const activeHarnesses = () =>
    [...new Set([...draft.map((p) => p.preset), ...installed])].sort(
      comparePresetLabels,
    );
  function needsAccountTag(preset: string) {
    const count =
      draft.filter((p) => p.preset === preset).length +
      (hasDefaultAccount(preset) ? 1 : 0);
    return count > 1;
  }
  function label(p: Profile, showTag = false) {
    const state = labels.get(p.id);
    const base =
      showTag || needsAccountTag(p.preset) || p.name !== p.preset
        ? `${PRESETS[p.preset].label} · ${p.name}`
        : PRESETS[p.preset].label;
    return base + (state ? " · " + state : "");
  }
  function accountNote(id: string) {
    const alias = draftAliases.get(id);
    const state = defaultLabels.get(id);
    if (defaultInUse.has(id)) {
      const base = alias ? `${alias} (default in use)` : "default in use";
      if (id === "gemini" && !alias) return "default in use (read-only)";
      return base + (state ? " · " + state : "");
    }
    if (removals.has(id)) return "uninstall pending";
    if (defaultSignedIn(id)) {
      const base = alias ? `${alias} (default)` : "default";
      return `${base} · Signed in`;
    }
    if (!draft.some((p) => p.preset === id))
      return "installed, no named account";
  }
  function showHarnesses() {
    const list = activeHarnesses();
    if (!list.length) {
      console.log("No harnesses installed yet.");
      return;
    }
    for (const id of list) {
      const accounts = draft.filter((p) => p.preset === id);
      const note = accountNote(id);
      if (!accounts.length) {
        console.log(`  • ${PRESETS[id].label} · ${note}`);
        continue;
      }
      if (accounts.length === 1 && !note) {
        console.log("  • " + label(accounts[0], true));
        continue;
      }
      console.log("  • " + PRESETS[id].label);
      for (const p of accounts) {
        const state = labels.get(p.id);
        console.log("    - " + p.name + (state ? " · " + state : ""));
      }
      if (note) console.log("    - " + note);
    }
  }
  async function signIn(account: Profile, refresh = true) {
    try {
      await signInProfile(status, account, io, edit.requireConfigCurrent, true);
      if (refresh)
        labels.set(account.id, await profileStatus(status, account.name));
    } catch (error) {
      io.signal?.throwIfAborted();
      labels.delete(account.id);
      console.log(
        error instanceof OpenCodeGoError
          ? error.message
          : "Could not complete login. Check the terminal and harness installation.",
      );
      console.log("Retry with: " + edit.loginHint(account.name));
    }
  }
  const renameDefaults = () =>
    installed.filter((id) => !removals.has(id) && hasDefaultAccount(id));
  function showRenameOptions() {
    console.log("\nRename tag");
    const defaults = renameDefaults();
    if (!draft.length && !defaults.length) console.log("No accounts yet.");
    draft.forEach((p, i) => console.log(`${i + 1} - ${label(p, true)}`));
    defaults.forEach((id, i) => {
      const alias = draftAliases.get(id);
      const suffix = defaultInUse.has(id) ? " (default in use)" : " (default)";
      const state = defaultLabels.get(id);
      console.log(
        `${draft.length + i + 1} - ${PRESETS[id].label}${alias ? ` · ${alias}` : ""}${suffix}${state ? ` · ${state}` : ""}`,
      );
    });
  }
  async function updateHarnesses(ids: string[]) {
    console.log("\nChecking for harness updates…");
    const checks = await Promise.all(
      ids.map(async (id) => {
        const h = harness(dir, id, status);
        try {
          return { h, updates: await h.checkUpdates(bots, io.signal) };
        } catch {
          return { h, failed: true };
        }
      }),
    );
    io.signal?.throwIfAborted();
    const available = checks.flatMap(({ h, updates, failed }) => {
      if (updates?.length) return [{ h, updates }];
      const reason = failed
        ? "could not check installed versions or reach the npm registry"
        : updates
          ? "up to date"
          : "bundled by Fio; updates are managed by Fio releases";
      console.log(`  • ${h.preset.label} · ${reason}`);
      return [];
    });
    while (available.length) {
      console.log("\nAvailable harness updates");
      available.forEach(({ h, updates }, i) => {
        console.log(`${i + 1} - ${h.preset.label}`);
        for (const { name, current, latest } of updates)
          console.log(`    ${name}: ${current} → ${latest}`);
      });
      console.log("b - Back");
      const choice = (await io.ask("Harness to update")).toLowerCase();
      if (sectionAction(choice) === "back") return;
      const index = Number(choice) - 1;
      const candidate = /^[1-9]\d*$/.test(choice)
        ? available[index]
        : undefined;
      if (!candidate) {
        console.log("Invalid choice.");
        continue;
      }
      const { h, updates } = candidate;
      const answer = await confirmProfileChange(
        io,
        `Update ${h.preset.label} now? This changes the shared installation for all its accounts (y/N)`,
        ["yes", "no"],
        "n",
      );
      if (!/^y(es)?$/i.test(answer.trim())) continue;
      try {
        withRegistryLock(dir, () => {
          edit.requireCurrent(true);
          h.update(bots, updates);
        });
        console.log(
          `Updated ${h.preset.label}. Restart Fio to use the new versions.`,
        );
      } catch {
        io.signal?.throwIfAborted();
        console.log(
          `Could not update ${h.preset.label}. Check the installation and try again.`,
        );
      }
      available.splice(index, 1);
    }
  }
  async function configureHarnessApprovals(
    preset: "agy" | "devin",
    showCurrent = false,
  ) {
    if (preset === "agy") {
      const current = readAntigravityMode(dir);
      console.log(
        `\nAntigravity approvals${showCurrent ? ` (current: ${current ?? "Agent-managed"})` : ""}\n1 - Default (Antigravity asks for approvals as needed)\n2 - Auto (allows workspace edits and sandboxed commands without asking)\n3 - Agent-managed (keep the agent's current mode; Enter keeps this option)`,
      );
      for (;;) {
        const choice = (await io.ask("Approval mode", "3")).trim();
        if (!choice || ["1", "2", "3"].includes(choice)) {
          edit.requireCurrent(true, "save");
          writeAntigravityMode(
            dir,
            choice === "1" ? "default" : choice === "2" ? "auto" : undefined,
          );
          return;
        }
        console.log("Invalid choice.");
      }
    }
    const current = readDevinMode(dir);
    console.log(
      `\nDevin approvals${showCurrent ? ` (current: ${current ?? "Agent-managed"})` : ""}\n1 - Code (accept edits; ask for commands and other tools)\n2 - Smart (auto-approve actions Devin judges safe)\n3 - Bypass (auto-approve all tool calls)\n4 - Agent-managed (keep Devin's current mode; Enter keeps this option)`,
    );
    for (;;) {
      const choice = (await io.ask("Approval mode", "4")).trim();
      if (!choice || ["1", "2", "3", "4"].includes(choice)) {
        edit.requireCurrent(true, "save");
        writeDevinMode(
          dir,
          choice === "1"
            ? "accept-edits"
            : choice === "2"
              ? "smart"
              : choice === "3"
                ? "bypass"
                : undefined,
        );
        return;
      }
      console.log("Invalid choice.");
    }
  }
  for (;;) {
    console.log("\nHarnesses");
    showHarnesses();
    // Offer only the actions that apply to the current draft.
    const addable = installed.filter(
      (id) => NEW_PRESETS.includes(id) && !removals.has(id),
    );
    const updatable = installed.filter((id) => !removals.has(id));
    const approvalHarnesses = installed.filter(
      (id) => (id === "agy" || id === "devin") && !removals.has(id),
    );
    const shared = (p: Profile) =>
      draft.filter((other) => other.preset === p.preset).length > 1;
    const actions = [
      ["1", "New"],
      ...(addable.length ? [["2", "Add account"]] : []),
      ...(draft.some(shared) ? [["3", "Remove account"]] : []),
      ...(draft.length || renameDefaults().length ? [["5", "Rename tag"]] : []),
      ...(installed.length ? [["6", "Uninstall harness"]] : []),
      ...(updatable.length ? [["7", "Check for updates"]] : []),
      ...(approvalHarnesses.length ? [["8", "Approval mode"]] : []),
    ];
    console.log(
      actions.map(([, name], i) => `${i + 1} - ${name}`).join("\n") +
        "\n" +
        SECTION_END,
    );
    const choice = (await io.ask("Choice")).toLowerCase();
    const action = sectionAction(choice);
    if (action === "back") {
      restore();
      return "back";
    }
    if (action === "save") return "save";
    const key = /^[1-9]$/.test(choice) ? actions[Number(choice) - 1]?.[0] : "";
    if (!key) {
      if (choice) console.log("Invalid choice.");
      continue;
    }
    if (key === "7") {
      await updateHarnesses(updatable);
      continue;
    }
    const create = key === "1";
    const uninstall = key === "6";
    const configureApprovals = key === "8";
    const pickHarness = key === "2" || uninstall || configureApprovals;
    const harnesses = uninstall
      ? installed
      : configureApprovals
        ? approvalHarnesses
        : addable;
    const candidates = key === "3" ? draft.filter(shared) : draft;
    if (create)
      NEW_PRESETS.forEach((id, i) =>
        console.log(`${i + 1} - ${PRESETS[id].label}`),
      );
    else if (pickHarness) {
      if (!harnesses.length) {
        console.log("No harnesses installed yet.");
        continue;
      }
      harnesses.forEach((id, i) =>
        console.log(`${i + 1} - ${PRESETS[id].label}`),
      );
    } else if (key === "5") {
      showRenameOptions();
      if (!draft.length && !renameDefaults().length) continue;
    } else candidates.forEach((p, i) => console.log(`${i + 1} - ${label(p)}`));
    console.log("b - Cancel");
    const selection = (
      await io.ask(create || pickHarness ? "Harness number" : "Account number")
    ).toLowerCase();
    if (!/^[1-9]\d*$/.test(selection)) {
      if (selection && sectionAction(selection) !== "back")
        console.log("Invalid choice.");
      continue;
    }
    const index = Number(selection) - 1;
    const defaultRenamePreset =
      key === "5" && index >= draft.length
        ? renameDefaults()[index - draft.length]
        : undefined;
    const source =
      create || pickHarness || defaultRenamePreset
        ? undefined
        : candidates[index];
    const preset = create
      ? NEW_PRESETS[index]
      : pickHarness
        ? harnesses[index]
        : (defaultRenamePreset ?? source?.preset);
    if (!preset) {
      console.log("Invalid choice.");
      continue;
    }
    if (defaultRenamePreset) {
      const oldLabel =
        draftAliases.get(defaultRenamePreset) ??
        PRESETS[defaultRenamePreset].label;
      const name = await edit.askTag(
        io,
        defaultRenamePreset,
        undefined,
        false,
        defaultRenamePreset,
      );
      if (!name) continue;
      draftAliases.set(defaultRenamePreset, name);
      console.log(
        `Rename staged: "${oldLabel}" → "${name}". Save and restart applies it.`,
      );
      continue;
    }
    if (removals.has(preset)) {
      console.log(
        "Uninstall already staged. Ctrl+C exits setup without saving.",
      );
      continue;
    }
    if (configureApprovals && (preset === "agy" || preset === "devin")) {
      try {
        await configureHarnessApprovals(preset, true);
        console.log(`Saved ${PRESETS[preset].label} approval mode.`);
      } catch (error) {
        io.signal?.throwIfAborted();
        console.log(
          error instanceof Error
            ? error.message
            : "Could not save approval mode.",
        );
      }
      continue;
    }
    if (uninstall) {
      edit.requireCurrent();
      const accounts = draft.filter((p) => p.preset === preset);
      const registered = original.filter((p) => p.preset === preset);
      const pending = registered.filter(
        (p) => !accounts.some((a) => a.id === p.id),
      );
      if (accounts.length)
        console.log("Account tags: " + accounts.map((p) => p.name).join(", "));
      if (pending.length)
        console.log(
          "Pending removal: " + pending.map((p) => p.name).join(", "),
        );
      let plan;
      try {
        plan = prepareUninstall(status, preset, original);
      } catch {
        console.log(
          "Unsafe installation or invalid configuration. Check paths and bot settings.",
        );
        continue;
      }
      if (plan.users) {
        console.log("Harness in use by: " + plan.users.join(", "));
        console.log("Reassign those bots or update their settings first.");
        continue;
      }
      if (accounts.length || pending.length) {
        edit.requireCurrent(true, "save");
        for (const p of accounts) {
          const old = saved.get(p.id);
          if (old && old.name !== p.name)
            console.log(`Saved as: ${old.name} (draft: ${p.name})`);
        }
        console.log(
          "Remove these tags now and move managed binaries to backup.\nHomes and login files stay. Back won't undo this.",
        );
        const confirm = await confirmProfileChange(
          io,
          `Uninstall ${PRESETS[preset].label}? Type remove ${preset} to confirm`,
          [`remove ${preset}`],
        );
        if (confirm.trim() !== `remove ${preset}`) {
          console.log("Uninstall cancelled.");
          continue;
        }
        const keep = (p: Profile) => p.preset !== preset;
        const next = original.filter(keep);
        const nextAliases = new Map(originalAliases);
        nextAliases.delete(preset);
        edit.save(next, new Map([[preset, plan]]), false, nextAliases);
        for (const p of registered) saved.delete(p.id);
        original.splice(0, original.length, ...next);
        draft.splice(0, draft.length, ...draft.filter(keep));
        originalAliases.delete(preset);
        draftAliases.delete(preset);
        installed.splice(installed.indexOf(preset), 1);
        continue;
      }
      console.log("Only managed binaries move to backup. Login files stay.");
      const confirm = await confirmProfileChange(
        io,
        `Uninstall ${PRESETS[preset].label}? Type ${preset} to confirm`,
        [preset],
      );
      if (confirm.trim() === preset) {
        removals.set(preset, plan);
        console.log("Uninstall staged. Save and restart applies it.");
      } else console.log("Uninstall cancelled.");
      continue;
    }
    if (key === "3") {
      if (profileInUse(status, source!.id)) {
        console.log(
          "Profile in use or configuration unsafe. Check bot bindings.",
        );
        continue;
      }
      const confirm = (
        await confirmProfileChange(
          io,
          `Remove ${PRESETS[source!.preset].label} account "${source!.name}"? (y/N)`,
          ["yes", "no"],
          "n",
        )
      ).trim();
      if (!/^y(es)?$/i.test(confirm)) {
        console.log("Removal cancelled.");
        continue;
      }
      draft.splice(draft.indexOf(source!), 1);
      console.log(
        `Removal of "${source!.name}" staged. Save and restart applies it; login files and binaries stay.`,
      );
      continue;
    }
    const name = await edit.askTag(io, preset, source, !source);
    if (!name) continue;
    if (source) {
      draft[draft.indexOf(source)] = { ...source, name };
      console.log(
        `Rename staged: "${source.name}" → "${name}". Save and restart applies it.`,
      );
      continue;
    }
    const h = harness(dir, preset, status);
    if (h.availability(bots) === "blocked") {
      console.log("Unsafe installation directory.");
      continue;
    }
    const profile = { name, preset, id: randomUUID() };
    const terminal = !!process.stdin.isTTY && !!process.stdout.isTTY;
    try {
      edit.requireCurrent(true, "save");
      h.requireSafe(bots);
      if (!h.installed(bots)) {
        console.log(
          preset === "agy"
            ? "Installing the verified Antigravity CLI binary…"
            : preset === "devin"
              ? "Installing the verified Devin CLI binary…"
              : "Installing via npm: " + h.preset.packages.join(" "),
        );
        try {
          h.install(bots);
        } catch {
          console.log("Installation failed. Account not saved.");
          // Keep the old harnesses available rather than strand the draft.
          if (removals.size) {
            removals.clear();
            console.log(
              "Pending uninstalls cancelled. Installed harnesses stay available.",
            );
          }
          continue;
        }
        if (preset === "agy" || preset === "devin") {
          await configureHarnessApprovals(preset);
        }
      }
      // Publish only this account, then keep it in both views across Save and Back.
      edit.save(
        [...original, profile],
        new Map(),
        terminal,
        originalAliases,
        true,
      );
    } catch (error) {
      io.signal?.throwIfAborted();
      console.log(
        (error instanceof Error ? error.message : "Could not save.") +
          " Account not saved.",
      );
      continue;
    }
    original.push(profile);
    draft.push(profile);
    saved.set(profile.id, profile);
    if (!installed.includes(preset)) {
      installed.push(preset);
      installed.sort(comparePresetLabels);
    }
    console.log(`Saved ${PRESETS[preset].label} account ${name}.`);
    if (terminal) await signIn(profile);
  }
}
