import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

export class OpenCodeGoError extends Error {
  constructor() {
    super(
      "Cannot safely update auth.json. Check the file or use native OpenCode login.",
    );
  }
}

function version(s: BigIntStats) {
  return [s.dev, s.ino, s.ctimeNs].join(":");
}

function snapshot(path: string, cleanup = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    Number(stat.uid) !== process.getuid?.() ||
    (stat.mode & 0o7777n) !== 0o600n ||
    stat.size > 1024n * 1024n
  )
    throw new OpenCodeGoError();
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const id = version(stat);
    if (version(fstatSync(fd, { bigint: true })) !== id)
      throw new OpenCodeGoError();
    const bytes = readFileSync(fd);
    if (version(fstatSync(fd, { bigint: true })) !== id)
      throw new OpenCodeGoError();
    return {
      id,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
    };
  } finally {
    try {
      closeSync(fd);
    } catch (error) {
      // A read-only close error doesn't invalidate a completed cleanup check.
      if (!cleanup) throw error;
    }
  }
}

// JSON.parse checks the grammar but discards duplicate names and rounds numbers.
// Scan the validated text for decoded names and the span of the Go object.
export function readAuth(dir: string) {
  const original = snapshot(join(dir, "auth.json"));
  if (!original) return;
  const { text } = original;
  const providers = JSON.parse(text);
  const object = (value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(providers) || !Object.values(providers).every(object))
    throw new OpenCodeGoError();
  const stack: Set<string>[] = [];
  let go = false;
  let start = text.lastIndexOf("}");
  let end = start;
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token[2]) {
      const name = JSON.parse(token[1]);
      const keys = stack.at(-1)!;
      if (keys.has(name)) throw new OpenCodeGoError();
      keys.add(name);
      if (stack.length === 1) go = name === "opencode-go";
    } else if (token[0] === "{") {
      if (stack.length === 1 && go) start = token.index;
      stack.push(new Set());
    } else if (token[0] === "}") {
      stack.pop();
      if (stack.length === 1 && go) end = token.index + 1;
    }
  }
  const replace = Object.hasOwn(providers, "opencode-go");
  const prefix = replace
    ? ""
    : (Object.keys(providers).length ? "," : "") + '"opencode-go":';
  return {
    original,
    replace,
    merge: (value: string) =>
      text.slice(0, start) + prefix + value + text.slice(end),
  };
}

type Existing = ReturnType<typeof readAuth>;

// Exchange puts the actual displaced file at the backup name atomically.
// Serialize Fio writers on the pinned directory. Check both leaves immediately
// before the syscall and check what landed before releasing the lock.
function exchange(
  dir: string,
  backup: string,
  original: string,
  staged: string,
) {
  const fd = openSync(dir, constants.O_DIRECTORY);
  try {
    const result = spawnSync(
      "/usr/bin/python3",
      [
        "-IBS",
        "-c",
        `
import ctypes, fcntl, os, stat, sys
fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
auth, backup = b"auth.json", os.fsencode(sys.argv[1])
def version(name):
    s = os.stat(name, dir_fd=3, follow_symlinks=False)
    return s.st_dev, s.st_ino, s.st_ctime_ns, s.st_mtime_ns, s.st_size, s.st_mode, s.st_nlink, s.st_uid
def expected(stat):
    return ":".join(map(str, stat[:3]))
def moved(new, old):
    # The exchange changes ctime on both files.
    return new[:2] == old[:2] and new[3:] == old[3:]
def swap():
    if rename(3, auth, 3, backup, 2): sys.exit(1)
rename = ctypes.CDLL(None).renameat2
new, old = version(backup), version(auth)
if [expected(old), expected(new)] != sys.argv[2:]: sys.exit(1)
swap()
active, displaced = version(auth), version(backup)
installed, saved = moved(active, new), moved(displaced, old)
if not (installed and saved):
    # A regular active file may already contain another writer's update.
    # Restore a displaced competitor or undo an unsafe staged substitution.
    undo = installed or (saved and not stat.S_ISREG(active[5]))
    if undo and version(auth) == active and version(backup) == displaced:
        swap()
    sys.exit(1)
`,
        backup,
        original,
        staged,
      ],
      { env: {}, stdio: ["ignore", "ignore", "ignore", fd] },
    );
    if (result.error || result.status !== 0) throw new OpenCodeGoError();
  } finally {
    closeSync(fd);
  }
}

export function publishAuth(
  dir: string,
  existing: Existing,
  key: string,
  requireCurrent: () => void,
) {
  const auth = join(dir, "auth.json");
  const value = JSON.stringify({ type: "api", key });
  const text = existing ? existing.merge(value) : `{"opencode-go":${value}}`;
  const name = existing ? "auth.json.bak-" + randomUUID() : "." + randomUUID();
  const tmp = join(dir, name);
  const fd = openSync(tmp, "wx", 0o600);
  let published = false;
  let staged: BigIntStats | undefined;
  try {
    try {
      writeFileSync(fd, text);
      staged = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
    }
    requireCurrent();
    const current = snapshot(auth);
    const candidate = snapshot(tmp);
    if (
      current?.id !== existing?.original.id ||
      current?.text !== existing?.original.text ||
      candidate?.id !== version(staged) ||
      candidate.text !== text
    )
      throw new OpenCodeGoError();
    if (existing) exchange(dir, name, existing.original.id, version(staged));
    else linkSync(tmp, auth);
    published = true;
    if (existing) console.log("Private backup beside auth.json: " + name);
  } finally {
    if (!published || !existing) {
      try {
        const file = lstatSync(tmp, { bigint: true });
        if (
          !staged ||
          file.dev !== staged.dev ||
          file.ino !== staged.ino ||
          (!published &&
            (snapshot(tmp, true)?.text !== text ||
              version(lstatSync(tmp, { bigint: true })) !== version(file)))
        )
          throw new OpenCodeGoError();
        unlinkSync(tmp);
      } catch {
        console.warn(
          "Warning: check the OpenCode directory. A temporary file or backup may remain: " +
            name,
        );
      }
    }
  }
}
