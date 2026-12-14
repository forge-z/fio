import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  WEB_CHOICES,
  WEB_KEY_ENV,
  type WebConfig,
  type WebKeys,
} from "./providers.js";

type Settings = WebConfig & { keys: WebKeys };

export function validChain<P extends string>(
  value: unknown,
  choices: readonly P[],
): value is P[] {
  return (
    Array.isArray(value) &&
    value.every((p) => choices.includes(p)) &&
    new Set(value).size === value.length
  );
}
export function validKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[!-~]{1,4096}$/.test(value) &&
    !/^replace_with/i.test(value)
  );
}
function validate(value: Settings) {
  if (
    !validChain(value.search, WEB_CHOICES.search) ||
    !validChain(value.extract, WEB_CHOICES.extract) ||
    Object.keys(value).some(
      (k) => !["search", "extract", "keys"].includes(k),
    ) ||
    !value.keys ||
    typeof value.keys !== "object" ||
    Array.isArray(value.keys) ||
    Object.entries(value.keys).some(
      ([p, key]) => !Object.hasOwn(WEB_KEY_ENV, p) || !validKey(key),
    )
  )
    throw new Error("Invalid web settings.");
}
// Allow mounted secret symlinks for operator-provided _FILE paths. Fio's
// own settings must be a private regular file owned by the current user.
function readBounded(path: string, settings = false) {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      (settings ? constants.O_NOFOLLOW : 0),
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > (settings ? 128 * 1024 : 8192) ||
      (settings &&
        (stat.nlink !== 1 ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o077) !== 0))
    )
      throw new Error();
    const bytes = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, null);
    if (count !== stat.size) throw new Error();
    return bytes.toString("utf8", 0, count);
  } finally {
    closeSync(fd);
  }
}

export function readWeb(dataDir: string): Settings {
  try {
    const settings = JSON.parse(readBounded(join(dataDir, "web.json"), true));
    validate(settings);
    return settings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { search: [], extract: [], keys: {} };
    throw new Error("Invalid web settings.");
  }
}

export function saveWeb(dataDir: string, settings: Settings) {
  validate(settings);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, `.web-${randomUUID()}.tmp`);
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(settings));
    } finally {
      closeSync(fd);
    }
    renameSync(path, join(dataDir, "web.json"));
  } catch {
    unlinkSync(path);
    throw new Error("Could not save web settings.");
  }
}

export function resolveKeys(settings: Settings, env: NodeJS.ProcessEnv) {
  const keys: WebKeys = {};
  for (const p of new Set([...settings.search, ...settings.extract])) {
    if (p === "local") continue;
    const name = WEB_KEY_ENV[p];
    const file = env[name + "_FILE"];
    const stored = settings.keys[p];
    if (file === undefined && stored) keys[p] = stored;
    try {
      const raw = file !== undefined ? readBounded(file) : env[name];
      const key = raw?.trim().replace(/^Bearer\s+/i, "");
      if (validKey(key)) keys[p] = key;
    } catch {
      // An unreadable override disables this provider without leaking its path.
    }
  }
  return keys;
}
export function loadWeb(dataDir: string, env: NodeJS.ProcessEnv): Settings {
  const settings = readWeb(dataDir);
  return { ...settings, keys: resolveKeys(settings, env) };
}

const reserved = new Set(
  Object.values(WEB_KEY_ENV).flatMap((name) => [name, name + "_FILE"]),
);

// Apply the same denylist to the agent, installer, channels and extra MCPs.
// Collect only variable names on bots, never the resolved secrets.
export function webVariables(env: NodeJS.ProcessEnv, dataDir?: string) {
  const normalize = (value?: string) =>
    value?.trim().replace(/^Bearer\s+/i, "");
  const values = new Set<string>();
  for (const name of reserved) {
    const value = normalize(env[name]);
    if (value) values.add(value);
  }
  if (dataDir) {
    const settings = readWeb(dataDir);
    for (const key of [
      ...Object.values(settings.keys),
      ...Object.values(
        resolveKeys({ ...settings, search: WEB_CHOICES.search }, env),
      ),
    ])
      if (key) values.add(key);
  }
  return (name: string) =>
    reserved.has(name) || values.has(normalize(env[name]) ?? "");
}
