import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

// Only these fixed diagnostics may cross the CLI boundary. System, SQLite and
// JSON errors can include paths, identifiers or fragments of private records.
export class BackupError extends Error {}

export function check(
  ok: unknown,
  message = "Unsafe or incompatible backup data.",
): asserts ok {
  if (!ok) throw new BackupError(message);
}

export const exists = (path: string) =>
  !!lstatSync(path, { throwIfNoEntry: false });

// Paths are resolved once at the CLI boundary. Require a trusted, stationary
// directory tree; this cannot defend against another writer under our UID.
export function directory(path: string, privateMode = true) {
  const info = lstatSync(path);
  check(
    info.isDirectory() &&
      info.uid === process.getuid?.() &&
      !(info.mode & (privateMode ? 0o077 : 0o022)) &&
      realpathSync.native(path) === path,
    "Use owner-controlled directories without links and private storage (0700).",
  );
}

export function read(path: string, limit: number, privateMode = true) {
  directory(dirname(path), privateMode);
  const info = lstatSync(path);
  check(
    info.isFile() &&
      info.uid === process.getuid?.() &&
      info.nlink === 1 &&
      !(info.mode & (privateMode ? 0o077 : 0o022)) &&
      info.size <= limit,
    "Check file size, ownership, links and permissions.",
  );
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = fstatSync(fd);
    check(
      current.dev === info.dev &&
        current.ino === info.ino &&
        current.size === info.size,
    );
    const bytes = Buffer.alloc(info.size);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      check(n > 0);
      at += n;
    }
    check(fstatSync(fd).ctimeMs === info.ctimeMs);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function create(path: string, data: Buffer) {
  directory(dirname(path));
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
