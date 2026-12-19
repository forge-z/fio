import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { constants as osConstants } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
import {
  agentEnv,
  canonicalPath,
  inspectConfig,
  overlaps,
  resolveRefs,
  storagePaths,
  type BotConfig,
} from "./config.js";
import { harness, isPiPreset, profilePaths } from "./harnesses.js";

type Status = ReturnType<typeof inspectConfig>;

// Follow each hop before consuming "..". A link inside the installation
// can point back outside it and disappear from the final realpath.
function traverses(path: string, root: string) {
  if (!isAbsolute(path)) throw new Error("Unresolved path.");
  const parts = path.split(sep);
  let parent: string = sep;
  let links = 0;
  while (parts.length) {
    const next = join(parent, parts.shift()!);
    if (next === root) return true;
    if (lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (++links > 40) throw new Error("Too many symbolic links.");
      const target = readlinkSync(next);
      if (isAbsolute(target)) parent = sep;
      parts.unshift(...target.split(sep));
    } else parent = next;
  }
  return false;
}

function references(
  bot: BotConfig,
  bots: BotConfig[],
  root: string,
  commands: string[] = [],
) {
  const agentPath = agentEnv(bot, bots).PATH ?? "/usr/bin:/bin";
  return [bot.agent, ...bot.mcpServers].some((spec) => {
    if (!("command" in spec)) return false;
    let cwd = bot.agent.cwd;
    const absolute = (value: string) =>
      isAbsolute(value) ? value : cwd + sep + value;
    const within = (value: string) => traverses(absolute(value), root);
    function usesCommand(command: string, path: string) {
      if (commands.includes(command)) return true;
      if (command.includes(sep)) return within(command);
      for (const dir of path.split(delimiter)) {
        const candidate = absolute(dir ? dir + sep + command : command);
        try {
          accessSync(candidate, constants.X_OK);
          if (!statSync(candidate).isFile()) continue;
        } catch (error) {
          if (
            ["ENOENT", "ENOTDIR", "EACCES"].includes(
              (error as NodeJS.ErrnoException).code!,
            )
          )
            continue;
          throw error;
        }
        return within(candidate);
      }
      return false;
    }
    function usesEnv(key: string, value: string) {
      if (
        !/^(PATH|HOME|XDG_.*_HOME|CODEX_HOME|CLAUDE_CONFIG_DIR|PI_CODING_AGENT_DIR)$/.test(
          key,
        )
      )
        return false;
      const expanded = resolveRefs(value, process.env);
      return (key === "PATH" ? expanded.split(delimiter) : [expanded]).some(
        (path) => path && within(path),
      );
    }
    // An Executor CLI server generates its own environment at runtime; only
    // the configured CLI path can reference the harness root.
    if ("type" in spec && spec.type === "executor")
      return usesCommand(spec.command, agentPath);
    let path =
      spec === bot.agent || spec.env.PATH === undefined
        ? agentPath
        : resolveRefs(spec.env.PATH, process.env);
    if (
      usesCommand(spec.command, path) ||
      Object.entries(spec.env).some(([key, value]) => usesEnv(key, value))
    )
      return true;
    const args = [...spec.args];
    if (basename(spec.command) === "env") {
      while (args[0]?.startsWith("-")) {
        const option = args.shift()!;
        if (option === "--") break;
        if (option === "-i" || option === "--ignore-environment") {
          path = "/usr/bin:/bin";
          continue;
        }
        const unset = option === "-u" || option === "--unset";
        if (!unset && option !== "-C" && option !== "--chdir")
          throw new Error("Unsupported env option.");
        const operand = args.shift();
        if (!operand) throw new Error("Missing env operand.");
        if (unset) {
          if (operand === "PATH") path = "/usr/bin:/bin";
        } else {
          cwd = absolute(operand);
          if (within(cwd)) return true;
        }
      }
      while (args[0]?.includes("=")) {
        const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(
          args.shift()!,
        );
        if (!assignment) throw new Error("Invalid env assignment.");
        const [, key, value] = assignment;
        if (usesEnv(key, value)) return true;
        if (key === "PATH") path = resolveRefs(value, process.env);
      }
      const command = args.shift();
      if (!command || basename(command) === "env")
        throw new Error("Unresolved env command.");
      if (usesCommand(command, path)) return true;
    }
    return args.some(within);
  });
}

// The menu can outlive a config edit. Check both the caller's bots and the
// current file, including disabled rows and pre-profile installations.
function usageScopes(status: Status) {
  const { dataDir, configFile } = status;
  if (configFile && lstatSync(configFile + ".lock", { throwIfNoEntry: false }))
    throw new Error();

  const scopes = [status];
  if (configFile && lstatSync(configFile, { throwIfNoEntry: false })) {
    scopes.push(
      inspectConfig(readFileSync(configFile, "utf8"), {
        baseDir: dirname(configFile),
        configFile,
        dataDir,
        env: process.env,
        editing: true,
      }),
    );
  }
  return scopes;
}

export function profileInUse(status: Status, id: string) {
  try {
    const home = join(canonicalPath(status.dataDir), "profiles", id);
    return usageScopes(status).some(
      (scope) =>
        scope.errors.some((row) => row.length) ||
        scope.bots.some(
          (bot) =>
            bot.agent.env.FIO_PROFILE === id ||
            references(bot, scope.bots, home),
        ),
    );
  } catch {
    // Never orphan an account when a path or config cannot be checked.
    return true;
  }
}

function identity({ dev, ino }: BigIntStats) {
  return dev + "-" + ino;
}

function directoryId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Unsafe installation directory.");
  return identity(stat);
}

type Binding = { id: string; name: string; preset: string };
function harnessUsers(scopes: Status[], id: string, accounts: Binding[]) {
  const users = new Set<string>();
  for (const scope of scopes) {
    const h = harness(scope.dataDir, id, scope);
    for (const bot of scope.bots) {
      if (
        accounts.some((p) => bot.agent.env.FIO_PROFILE === p.id) ||
        references(bot, scope.bots, h.prefix, [
          id,
          h.preset.cli ?? id,
          h.preset.bin,
        ]) ||
        accounts.some((p) =>
          references(bot, scope.bots, join(scope.dataDir, "profiles", p.id)),
        )
      )
        users.add(bot.name);
    }
  }
  return [...users];
}

function check(status: Status, id: string, accounts: Binding[]) {
  if (
    process.platform !== "linux" ||
    !constants.O_DIRECTORY ||
    !constants.O_NOFOLLOW
  )
    throw new Error();
  const { dataDir } = status;
  const h = harness(dataDir, id, status);
  const root = join(dataDir, "harnesses");
  const modules = join(h.prefix, "node_modules");
  const conflicts = (path: string) =>
    traverses(path, root) || overlaps(canonicalPath(path), root);
  const scopes = usageScopes(status);
  const users = harnessUsers(scopes, id, accounts);
  if (users.length) return { users };
  for (const scope of scopes) {
    if (
      scope.errors.some((row) => row.length) ||
      scope.reservedPaths.some(conflicts) ||
      (scope.configFile && traverses(scope.configFile, h.prefix)) ||
      scope.bots.some((bot) =>
        storagePaths(bot, dataDir).some((path) => traverses(path, root)),
      ) ||
      !harness(dataDir, id, scope).installed(scope.bots)
    )
      throw new Error();
  }
  if (
    canonicalPath(dataDir) !== resolve(dataDir) ||
    !lstatSync(h.binDir).isDirectory() ||
    [
      "profiles",
      "credentials",
      ".restart",
      "web.json",
      "fio.sqlite",
      "fio.sqlite-wal",
      "fio.sqlite-shm",
    ].some((name) => conflicts(join(dataDir, name)))
  )
    throw new Error();
  const files = [h.agent.command, join(h.binDir, id)];
  if (files.some((path) => !canonicalPath(path).startsWith(modules + sep)))
    throw new Error();
  const rootId = directoryId(root);
  const prefixId = directoryId(h.prefix);
  const modulesId = directoryId(modules);
  const fileIds = files.map((path) =>
    identity(statSync(path, { bigint: true })),
  );
  return {
    id,
    root,
    modules,
    rootId,
    prefixId,
    modulesId,
    identity: [rootId, prefixId, modulesId, ...fileIds].join("/"),
  };
}

function unsafeCredential(path: string, root: string) {
  if (traverses(path, root) || canonicalPath(dirname(path)) !== dirname(path))
    return true;
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    return false;
  // Only the file may be linked. Require a fully resolved, private regular
  // file outside harnesses. Dangling or inaccessible links block uninstall.
  const target = realpathSync.native(path);
  const stat = statSync(path);
  return (
    overlaps(target, root) ||
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0
  );
}

export function prepareUninstall(
  status: Status,
  id: string,
  registered: Binding[] = [],
) {
  const accounts = registered.filter((p) => p.preset === id);
  function requireHomes() {
    const root = join(status.dataDir, "harnesses");
    for (const p of registered) {
      const env = profilePaths(status.dataDir, p.preset, p.id);
      const home = lstatSync(env.HOME, { throwIfNoEntry: false });
      if (!home && p.preset !== id) continue;
      const paths: string[] = [];
      if (p.preset === "codex") paths.push(join(env.CODEX_HOME, "auth.json"));
      if (p.preset === "claude")
        paths.push(join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
      if (p.preset === "agy") {
        const app = join(env.HOME, ".gemini/antigravity-cli");
        paths.push(
          join(env.HOME, ".gemini/config/config.json"),
          join(env.HOME, ".gemini/config/mcp_config.json"),
          join(app, "auth.json"),
          join(app, "credentials.json"),
          join(app, "remote_auth.json"),
          join(app, "mcp_oauth_tokens.json"),
        );
      }
      if (p.preset === "devin")
        paths.push(join(env.XDG_DATA_HOME, "devin/credentials.toml"));
      if (p.preset === "gemini")
        paths.push(
          join(env.HOME, ".gemini/oauth_creds.json"),
          join(env.HOME, ".gemini/google_accounts.json"),
        );
      if (p.preset === "opencode")
        paths.push(join(env.XDG_DATA_HOME, "opencode/auth.json"));
      if (p.preset === "copilot")
        paths.push(
          join(env.HOME, ".copilot/config.json"),
          join(env.HOME, ".copilot/hosts.json"),
          join(env.XDG_CONFIG_HOME, "github-copilot/hosts.json"),
        );
      if (isPiPreset(p.preset))
        paths.push(join(env.PI_CODING_AGENT_DIR, "auth.json"));
      if (
        !home?.isDirectory() ||
        Object.values(env).some(
          (path) => traverses(path, root) || canonicalPath(path) !== path,
        ) ||
        paths.some((path) => unsafeCredential(path, root))
      )
        throw new Error("Unsafe profile home. Reopen setup.");
    }
  }
  function validate() {
    try {
      requireHomes();
      return check(status, id, accounts);
    } catch {
      throw new Error(
        "Unsafe installation or invalid configuration. Check paths and bot settings.",
      );
    }
  }
  const before = validate();
  if (before.users) return { users: before.users };
  const requireCurrent = () => {
    const current = validate();
    if ("users" in current || current.identity !== before.identity)
      throw new Error("Installation changed. Reopen setup.");
    return current;
  };
  return { requireCurrent, requireHomes, accounts };
}

export type UninstallPlan = Extract<
  ReturnType<typeof prepareUninstall>,
  { requireCurrent: unknown }
>;

// Node's renameSync can replace an empty directory. Pass only the pinned
// parents to libc renameat2(RENAME_NOREPLACE), never a shell or user paths.
function renameNoReplace(from: number, to: number) {
  const result = spawnSync(
    "/usr/bin/python3",
    [
      "-IBS",
      "-c",
      `
import ctypes, sys
rename = ctypes.CDLL(None, use_errno=True).renameat2
rc = rename(3, b"node_modules", 4, b"node_modules", 1)
sys.exit(ctypes.get_errno() if rc else 0)
`,
    ],
    {
      env: {},
      stdio: ["ignore", "ignore", "ignore", from, to],
    },
  );
  // Renaming the installed directory onto itself must fail with EEXIST.
  const expected = from === to ? osConstants.errno.EEXIST : 0;
  if (result.error || result.status !== expected)
    throw new Error("Atomic renameat2 unavailable or destination occupied.");
}

// Keep both ends of each rename pinned until the index is committed or all
// completed moves have been rolled back. Never reopen a parent for recovery.
export function commitUninstalls(
  plans: Iterable<UninstallPlan>,
  publish: () => void,
) {
  const handles: number[] = [];
  const backups = new Map<string, string>();
  const bindings = new Map<string, BigIntStats>();
  const moved: {
    modules: string;
    backup: string;
    bindings?: string;
    restore: () => void;
  }[] = [];
  function pin(path: string, expected: string) {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    handles.push(fd);
    const dir = `/proc/self/fd/${fd}`;
    if (
      identity(fstatSync(fd, { bigint: true })) !== expected ||
      identity(statSync(dir, { bigint: true })) !== expected
    )
      throw new Error("Installation changed. Reopen setup.");
    return { dir, fd };
  }
  try {
    const pending = [...plans];
    for (const plan of pending) {
      const { id, root, rootId, prefixId, modules, modulesId } =
        plan.requireCurrent();
      const base = pin(root, rootId).dir;
      const prefix = pin(join(base, id), prefixId);
      renameNoReplace(prefix.fd, prefix.fd);
      const folder = mkdtempSync(join(base, `.${id}-backup-`));
      const backupId = directoryId(folder);
      backups.set(folder, backupId);
      const target = pin(folder, backupId);
      const records = join(target.dir, "accounts.json");
      if (plan.accounts.length) {
        const fd = openSync(records, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, JSON.stringify(plan.accounts) + "\n");
          } finally {
            bindings.set(records, fstatSync(fd, { bigint: true }));
          }
        } finally {
          closeSync(fd);
        }
      }
      const from = join(prefix.dir, "node_modules");
      const to = join(target.dir, "node_modules");
      const backup = join(root, basename(folder), "node_modules");
      function verifyParents() {
        if (
          directoryId(root) !== rootId ||
          directoryId(join(base, id)) !== prefixId ||
          directoryId(folder) !== backupId
        )
          throw new Error("Installation changed. Reopen setup.");
      }
      verifyParents();
      if (
        directoryId(from) !== modulesId ||
        lstatSync(to, { throwIfNoEntry: false })
      )
        throw new Error("Installation changed. Reopen setup.");
      renameSync(from, to);
      // The leaf can change between the last check and rename. Roll back
      // what actually landed in the private backup, even on a mismatch.
      let movedId: string;
      moved.push({
        modules,
        backup,
        bindings: plan.accounts.length
          ? join(dirname(backup), "accounts.json")
          : undefined,
        restore: () => {
          if (identity(lstatSync(to, { bigint: true })) !== movedId)
            throw new Error("Backup changed.");
          renameNoReplace(target.fd, prefix.fd);
          if (identity(lstatSync(from, { bigint: true })) !== movedId)
            throw new Error("Restored entry changed.");
        },
      });
      movedId = identity(lstatSync(to, { bigint: true }));
      verifyParents();
      if (movedId !== modulesId)
        throw new Error("Installation changed. Reopen setup.");
    }
    for (const [path, before] of bindings) {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (
        !stat ||
        identity(stat) !== identity(before) ||
        stat.ctimeNs !== before.ctimeNs ||
        stat.nlink !== 1n ||
        (stat.mode & 0o7777n) !== 0o600n
      )
        throw new Error("Account backup changed. Reopen setup.");
    }
    for (const plan of pending) plan.requireHomes();
    publish();
  } catch (error) {
    const failed: string[] = [];
    for (const { restore, modules, backup } of moved.reverse()) {
      try {
        restore();
      } catch {
        failed.push(`Could not restore ${modules} from backup ${backup}.`);
      }
    }
    for (const [path, before] of bindings) {
      try {
        if (
          !failed.length &&
          identity(lstatSync(path, { bigint: true })) === identity(before)
        )
          unlinkSync(path);
      } catch {
        // Leave an uncertain backup intact.
      }
    }
    for (const [folder, backupId] of backups) {
      try {
        if (directoryId(folder) === backupId) rmdirSync(folder);
      } catch {
        // Never remove a nonempty backup.
      }
    }
    if (failed.length) throw new Error(failed.join("\n"), { cause: error });
    throw error;
  } finally {
    for (const fd of handles) closeSync(fd);
  }
  for (const { modules, backup, bindings } of moved)
    console.log(
      `Backup: ${backup}\nTo restore, move it back to ${modules} while that path is absent.` +
        (bindings
          ? `\nRemoved tags: ${bindings}\nMerge these rows into profiles/index.json only if names and IDs are free.`
          : ""),
    );
}
