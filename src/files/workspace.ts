import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

function key(...parts: (string | number | undefined)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function botRoot(workspace: string, botName: string) {
  return resolve(workspace, "fio-files", key(botName));
}

export function fileScope(
  workspace: string,
  botName: string,
  chatId: string,
  threadId?: number,
) {
  return join(botRoot(workspace, botName), key(String(chatId), threadId));
}

const {
  O_RDONLY,
  O_DIRECTORY,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_WRONLY,
  O_CREAT,
  O_EXCL,
} = constants;
const directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const descriptor = (fd: number) => `/proc/self/fd/${fd}`;

// Anchor each lookup to an open directory on Linux, including the final operation.
export function inDirectory<T>(
  path: string,
  create: boolean,
  run: (dir: string) => T,
): T {
  let fd = openSync("/", directoryFlags);
  try {
    for (const part of resolve(path).split("/").filter(Boolean)) {
      const next = join(descriptor(fd), part);
      if (create) {
        try {
          mkdirSync(next, 0o700);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const child = openSync(next, directoryFlags);
      closeSync(fd);
      fd = child;
    }
    return run(descriptor(fd));
  } finally {
    closeSync(fd);
  }
}

export function ensureScope(scope: string) {
  inDirectory(scope, true, () => {});
}

const sensitive =
  /(?:^|[^a-z0-9])(?:credentials?|secrets?|(?:bot|access|refresh)?[-_]?tokens?|service[-_]?account|passwords?|auth|oauth|env|netrc|npmrc|id_rsa|id_ed25519|id_dsa|id_ecdsa|private[-_]?key|api[-_]?key|fio\.(?:ya?ml|sqlite))(?:[^a-z0-9]|$)|\.(?:pem|key|pfx|p12|kdbx)$/i;

// Defense in depth for obvious secrets copied into innocuous filenames.
// Scan with overlap to bound temporary strings even for large archives.
function containsSecret(bytes: Buffer) {
  const pattern =
    /-----BEGIN (?:[A-Z0-9 ]{0,32})PRIVATE KEY-----|\b\d{5,16}:[\w-]{30,50}\b|(?:bot[_-]?token|api[_-]?key|client[_-]?secret|access[_-]?token|password)["']?\s{0,8}[:=]\s{0,8}["']?\S/i;
  const step = 64 * 1024;
  for (let offset = 0; offset < bytes.length; offset += step) {
    if (pattern.test(bytes.toString("latin1", offset, offset + step + 128)))
      return true;
  }
  return false;
}

export function readFileForSend(scope: string, path: string) {
  const full = resolve(scope, path);
  const local = relative(scope, full);
  if (
    !local ||
    path.split("/").includes("..") ||
    /[\\\x00-\x1f\x7f]/.test(path) ||
    local
      .split("/")
      .some((part) => part.startsWith(".") || sensitive.test(part))
  ) {
    throw new Error("File path is not permitted");
  }
  const filename = basename(full);
  return inDirectory(dirname(full), false, (dir) => {
    const fd = openSync(
      join(dir, filename),
      O_RDONLY | O_NONBLOCK | O_NOFOLLOW,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 50 * 1024 * 1024) {
        throw new Error("Expected a regular file up to 50 MiB");
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(
          fd,
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!count) throw new Error("File changed during read");
        offset += count;
      }
      const after = fstatSync(fd);
      if (after.nlink !== 1 || after.ctimeMs !== stat.ctimeMs)
        throw new Error("File changed during read");
      if (containsSecret(bytes)) throw new Error("Sensitive file");
      return { bytes, filename };
    } finally {
      closeSync(fd);
    }
  });
}

function downloadStamp(id: string, stat: BigIntStats, digest: string) {
  return key(
    id,
    String(stat.ino),
    String(stat.birthtimeNs),
    String(stat.mtimeNs),
    String(stat.size),
    digest,
  ).slice(0, 20);
}

export function saveDownload(scope: string, name: string, bytes: Buffer) {
  const folder = join(scope, "downloads");
  const safe = basename(name)
    .replace(/[^a-zA-Z0-9_.-]/g, "_")
    .replace(/^\.+/, "")
    .slice(-160);
  const id = randomUUID();
  return inDirectory(folder, true, (dir) => {
    const target = join(dir, "." + id);
    const fd = openSync(
      target,
      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, bytes);
      const stat = fstatSync(fd, { bigint: true });
      const stamp = downloadStamp(
        id,
        stat,
        createHash("sha256").update(bytes).digest("hex"),
      );
      const filename = `${id}-${stamp}-${safe || "attachment"}`;
      renameSync(target, join(dir, filename));
      return join(folder, filename);
    } catch (error) {
      unlinkSync(target);
      throw error;
    } finally {
      closeSync(fd);
    }
  });
}

function expiredDownload(stat: BigIntStats, now: number) {
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    now - Number(stat.mtimeMs) >= 86_400_000
  );
}

function removeExpiredDownload(
  path: string,
  id: string,
  stamp: string,
  now: number,
) {
  if (!expiredDownload(lstatSync(path, { bigint: true }), now)) return;
  const fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!expiredDownload(stat, now)) return;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let remaining = stat.size; remaining > 0n;) {
      const size =
        remaining < BigInt(chunk.length) ? Number(remaining) : chunk.length;
      const count = readSync(fd, chunk, 0, size, null);
      if (!count) return;
      hash.update(chunk.subarray(0, count));
      remaining -= BigInt(count);
    }
    if (downloadStamp(id, stat, hash.digest("hex")) !== stamp) return;
    const current = lstatSync(path, { bigint: true });
    if (
      current.dev === stat.dev &&
      current.ino === stat.ino &&
      current.ctimeNs === stat.ctimeNs &&
      expiredDownload(current, now)
    )
      unlinkSync(path);
  } finally {
    closeSync(fd);
  }
}

export function cleanupFiles(
  workspace: string,
  botName: string,
  now = Date.now(),
) {
  const root = botRoot(workspace, botName);
  let entries: string[];
  try {
    entries = inDirectory(root, false, (dir) => readdirSync(dir));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^[0-9a-f]{64}$/.test(entry)) continue;
    try {
      inDirectory(join(root, entry, "downloads"), false, (dir) => {
        for (const file of readdirSync(dir)) {
          const match = /^([0-9a-f-]{36})-([0-9a-f]{20})-[\w.-]+$/.exec(file);
          if (!match) continue;
          try {
            removeExpiredDownload(join(dir, file), match[1], match[2], now);
          } catch {
            // Leave missing, replaced or inaccessible files alone.
          }
        }
      });
    } catch {
      // Missing, replaced or inaccessible directories are left alone.
    }
  }
}
