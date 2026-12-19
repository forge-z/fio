import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export type DevinMode = "accept-edits" | "smart" | "bypass";

const modeFile = (dataDir: string) => join(dataDir, "profiles", "devin.json");

export function isDevinMode(value: unknown): value is DevinMode {
  return value === "accept-edits" || value === "smart" || value === "bypass";
}

export function readDevinMode(dataDir: string): DevinMode | undefined {
  const file = modeFile(dataDir);
  try {
    if (!lstatSync(dirname(file)).isDirectory()) return;
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!fstatSync(fd).isFile()) return;
      const mode = JSON.parse(readFileSync(fd, "utf8"))?.mode;
      if (isDevinMode(mode)) return mode;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function writeDevinMode(
  dataDir: string,
  mode: DevinMode | undefined,
): void {
  const file = modeFile(dataDir);
  const dir = dirname(file);
  if (mode !== undefined) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Unsafe profile directory.");
  if (mode === undefined) {
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
  const staging = mkdtempSync(join(dir, ".devin-"));
  try {
    const staged = join(staging, "devin.json");
    writeFileSync(staged, JSON.stringify({ mode }) + "\n", { mode: 0o600 });
    renameSync(staged, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function isDevinAcp(agent: { command: string; args: string[] }) {
  return basename(agent.command) === "devin" && agent.args[0] === "acp";
}

// Pinned from https://static.devin.ai/cli/current/manifest.json.
// Never run the remote installer script.
const releases = {
  x64: {
    url: "https://static.devin.ai/cli/3000.17.20/devin-3000.17.20-x86_64-unknown-linux.tar.gz",
    sha256: "a78743a1469192f4d747a6bda4b20781b86d1c7820a4f85012eccb0e11edec18",
  },
  arm64: {
    url: "https://static.devin.ai/cli/3000.17.20/devin-3000.17.20-aarch64-unknown-linux.tar.gz",
    sha256: "5d029c66ba12c87b300fb3b5b1635959a1afde421f2e7925d2857cf770a63125",
  },
};

// Python is already required by the runtime. Stream into temporary files;
// publish only the verified regular binary member without extracting paths.
const install = `
import hashlib, os, shutil, sys, tarfile, tempfile, urllib.request
url, digest, target = sys.argv[1:]
# Anchor publication before the network round-trip, even if a parent moves.
folder = os.open(os.path.dirname(target), os.O_DIRECTORY | os.O_NOFOLLOW)
with tempfile.TemporaryFile() as archive:
    with urllib.request.urlopen(url, timeout=30) as response:
        if response.url != url:
            sys.exit(1)
        sha = hashlib.sha256()
        while chunk := response.read(1024 * 1024):
            if archive.tell() + len(chunk) > 256 * 1024 * 1024:
                sys.exit(1)
            sha.update(chunk)
            archive.write(chunk)
    if sha.hexdigest() != digest:
        sys.exit(1)
    archive.seek(0)
    with tarfile.open(fileobj=archive, mode='r:gz') as tar:
        member = tar.getmember('bin/devin')
        if not member.isfile() or member.size > 400 * 1024 * 1024:
            sys.exit(1)
        with tempfile.NamedTemporaryFile(dir=f"/proc/self/fd/{folder}") as binary:
            shutil.copyfileobj(tar.extractfile(member), binary)
            binary.flush()
            os.fchmod(binary.fileno(), 0o700)
            os.link(binary.name, os.path.basename(target), dst_dir_fd=folder)
`;

export function installDevin(command: string, env: NodeJS.ProcessEnv) {
  const arch = process.arch;
  if (process.platform !== "linux" || (arch !== "x64" && arch !== "arm64"))
    throw new Error("Devin CLI requires Linux x64 or arm64.");
  const { url, sha256 } = releases[arch];
  mkdirSync(dirname(command), { recursive: true, mode: 0o700 });
  const result = spawnSync(
    "python3",
    ["-I", "-c", install, url, sha256, command],
    { env, stdio: "ignore", timeout: 120000 },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      "Installation failed. Check Python 3, disk space and access to static.devin.ai.",
    );
}
