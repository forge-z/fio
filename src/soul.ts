// Per-bot operator persona ("SOUL"). Read once when the supervisor starts a
// bot, from a fixed operator root. Nothing the model, memory, chat or MCP can
// reach ever writes it or chooses its path. This is a per-run snapshot; it is
// only immutable against the harness if the operator also mounts the root
// read-only or runs the harness under another UID (see docs/memory.md).
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  canonicalPath,
  overlaps,
  SOUL_NAME,
  type BotConfig,
} from "./config.js";

export const SOUL_BYTES = 2048;

export class SoulError extends Error {}

const fail = (why: string): never => {
  throw new SoulError("Operator soul rejected: " + why + ".");
};

function trusted(stat: Stats, what: string) {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid && stat.uid !== 0)
    fail(what + " has another owner");
  if (stat.mode & 0o022) fail(what + " is group or world writable");
}

/** The operator root: `<dataDir>/souls`, never configurable per bot. */
export function soulRoot(dataDir: string) {
  return join(resolve(dataDir), "souls");
}

export function loadSoul(dataDir: string, bot: BotConfig): string {
  if (!bot.soul || !SOUL_NAME.test(bot.soul)) fail("invalid name");
  const root = soulRoot(dataDir);
  let real = "";
  try {
    real = realpathSync(root);
  } catch {
    fail("missing root");
  }
  // No symlink anywhere on the way: the resolved path must be the same path.
  if (real !== root) fail("root path contains a link");
  const dir = lstatSync(real);
  if (!dir.isDirectory()) fail("root is not a directory");
  trusted(dir, "root");
  // A world-writable ancestor without the sticky bit lets others swap it.
  for (let at = dirname(real); ; at = dirname(at)) {
    const mode = statSync(at).mode;
    if (mode & 0o002 && !(mode & 0o1000)) fail("ancestor is world writable");
    if (dirname(at) === at) break;
  }
  for (const path of [bot.agent.cwd, bot.memoryDir])
    if (overlaps(real, canonicalPath(path)))
      fail("root overlaps the workspace or shared memory");
  const file = join(real, bot.soul + ".md");
  let fd: number | undefined;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    fail("cannot open file without following links");
  }
  try {
    const stat = fstatSync(fd!);
    if (!stat.isFile()) fail("not a regular file");
    trusted(stat, "file");
    if (stat.size > SOUL_BYTES) fail("larger than 2048 bytes");
    const named = lstatSync(file);
    if (named.ino !== stat.ino || named.dev !== stat.dev)
      fail("file changed while opening");
    const buffer = Buffer.alloc(SOUL_BYTES + 1);
    const size = readSync(fd!, buffer, 0, buffer.length, 0);
    if (size > SOUL_BYTES) fail("larger than 2048 bytes");
    let text = "";
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, size),
      );
    } catch {
      fail("not UTF-8");
    }
    // TextDecoder already drops a leading BOM. Allow only tab and newline.
    for (const char of text) {
      const code = char.codePointAt(0)!;
      if (
        (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
        code === 0x7f ||
        code === 0x2028 ||
        code === 0x2029 ||
        /\p{Cf}/u.test(char)
      )
        fail("contains control characters");
    }
    const soul = text.trim();
    if (!soul) fail("empty");
    return soul;
  } finally {
    closeSync(fd!);
  }
}
