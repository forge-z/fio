import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

type Gateway = "telegram" | "whatsapp_agent";
type McpKind = "composio" | "executor" | "oauth" | "custom";
type Kind = Gateway | McpKind;

function binding(bot: string, nonce: string) {
  return createHash("sha256")
    .update(nonce)
    .update(bot.trim().toLowerCase())
    .digest("hex")
    .slice(0, 20)
    .toUpperCase();
}

export function newRef(kind: Gateway): string;
export function newRef(kind: McpKind, bot: string): string;
export function newRef(kind: Kind, bot?: string) {
  // Fit a 96-bit nonce and 80-bit bot binding within the 64-character env name limit.
  const gateway = kind === "telegram" || kind === "whatsapp_agent";
  const nonce = randomBytes(gateway ? 16 : 12)
    .toString("hex")
    .toUpperCase();
  const ref = `FIO_SAVED_${kind.toUpperCase()}_${nonce}`;
  if (gateway) return ref;
  if (!bot?.trim()) throw invalid();
  return ref + "_" + binding(bot, nonce);
}

const mcpRef =
  /^FIO_SAVED_(COMPOSIO|EXECUTOR|OAUTH|CUSTOM)_([A-F0-9]{24})_([A-F0-9]{20})$/;
export function secretKind(name: string) {
  const match =
    mcpRef.exec(name) ??
    /^FIO_SAVED_(TELEGRAM|WHATSAPP_AGENT)_[A-F0-9]{32}$/.exec(name);
  return match?.[1].toLowerCase() as Kind | undefined;
}
function invalid() {
  return new Error(
    "Cannot access a private Fio credential. Check ownership and permissions.",
  );
}
function directory(dataDir: string, create = false) {
  const dir = join(dataDir, "credentials");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw invalid();
  return dir;
}
const limit = 128 * 1024;
function valid(value: string) {
  return (
    value.length > 0 &&
    Buffer.byteLength(value) <= limit &&
    !/[\r\n\0]/.test(value)
  );
}
// Opaque references are never exported into process.env. An ordinary name
// belongs to the legacy environment, a missing private reference fails closed.
export function readSecret(dataDir: string, name: string) {
  if (!secretKind(name)) return;
  try {
    const fd = openSync(
      join(directory(dataDir), name),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > limit
      )
        throw invalid();
      const value = readFileSync(fd, "utf8");
      if (!valid(value)) throw invalid();
      return value;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalid();
  }
}
function write(dataDir: string, name: string, value: string, refresh: boolean) {
  if (!secretKind(name) || !valid(value)) throw invalid();
  const dir = directory(dataDir, true);
  const path = join(dir, name);
  const tmp = join(dir, "." + randomBytes(16).toString("hex"));
  writeFileSync(tmp, value, { flag: "wx", mode: 0o600, flush: true });
  if (refresh) renameSync(tmp, path);
  else
    try {
      linkSync(tmp, path);
    } finally {
      unlinkSync(tmp);
    }
}
// New refs are immutable, so a failed YAML publish can never change a
// running bot or invalidate the credentials referenced by a backup.
export function saveSecrets(
  dataDir: string,
  secrets: ReadonlyMap<string, string>,
  publish: () => void = () => {},
) {
  const staged: string[] = [];
  try {
    try {
      for (const [name, value] of secrets) {
        write(dataDir, name, value, false);
        staged.push(name);
      }
    } catch {
      throw invalid();
    }
    publish();
  } catch (error) {
    // Roll back only unpublished files created by this transaction.
    for (const name of staged) unlinkSync(join(directory(dataDir), name));
    throw error;
  }
}
export function refreshSecret(
  dataDir: string,
  name: string,
  previous: string,
  next: string,
) {
  if (secretKind(name) !== "oauth" || readSecret(dataDir, name) !== previous)
    throw invalid();
  write(dataDir, name, next, true);
}

// The immutable credential pins the destination even after a YAML edit.
export function customBearer(value: string, url: string): string {
  const saved = JSON.parse(value);
  if (
    saved?.url !== url ||
    typeof saved.token !== "string" ||
    !/^[!-~]+$/.test(saved.token)
  )
    throw invalid();
  return saved.token;
}

export function allowsHeader(
  ref: string,
  url: string,
  header: string | undefined,
  headersEnv: Record<string, string>,
  bot?: string,
) {
  const match = mcpRef.exec(ref);
  if (!match || (bot !== undefined && binding(bot, match[2]) !== match[3]))
    return false;
  const kind = match[1].toLowerCase();
  if (kind === "custom")
    return header === undefined && !Object.keys(headersEnv).length;
  if (kind === "oauth" && Object.keys(headersEnv).length) return false;
  return kind === "composio"
    ? url === "https://connect.composio.dev/mcp" &&
        header === "x-consumer-api-key"
    : (kind === "executor" || kind === "oauth") &&
        url === "https://mcp.executor.sh/mcp" &&
        header === undefined;
}
