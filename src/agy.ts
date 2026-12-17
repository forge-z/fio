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

export type AntigravityMode = "default" | "auto";

const modeFile = (dataDir: string) =>
  join(dataDir, "profiles", "antigravity.json");

export function readAntigravityMode(
  dataDir: string,
): AntigravityMode | undefined {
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
      if (mode === "default" || mode === "auto") return mode;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function writeAntigravityMode(
  dataDir: string,
  mode: AntigravityMode | undefined,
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
  const staging = mkdtempSync(join(dir, ".antigravity-"));
  try {
    const staged = join(staging, "antigravity.json");
    writeFileSync(staged, JSON.stringify({ mode }) + "\n", { mode: 0o600 });
    renameSync(staged, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function isAgyAcp(agent: { command: string; args: string[] }) {
  return (
    ["agy", "antigravity", "antigravity-cli"].includes(
      basename(agent.command),
    ) && agent.args[0] === "acp"
  );
}

// Pinned from the linux_{amd64,arm64}.json manifests referenced by
// https://antigravity.google/cli/install.sh. Never run the remote installer.
const releases = {
  x64: {
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-x64/cli_linux_x64.tar.gz",
    sha512:
      "de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868",
  },
  arm64: {
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-arm/cli_linux_arm64.tar.gz",
    sha512:
      "9d8cd240217558b6bfd78d1128f61972266e2da8461f1c0a099e211042847863c50bc9873232f3927b123901585faa8513375b614cd4318817452b41562f0e83",
  },
};

// Python is already required by the runtime. Stream into temporary files;
// publish only a verified regular member, without extracting archive paths.
const install = `
import hashlib, os, shutil, sys, tarfile, tempfile, urllib.request
url, digest, target = sys.argv[1:]
# Anchor publication before the network round-trip, even if a parent moves.
folder = os.open(os.path.dirname(target), os.O_DIRECTORY | os.O_NOFOLLOW)
with tempfile.TemporaryFile() as archive:
    with urllib.request.urlopen(url, timeout=30) as response:
        if response.url != url:
            sys.exit(1)
        sha = hashlib.sha512()
        while chunk := response.read(1024 * 1024):
            if archive.tell() + len(chunk) > 160 * 1024 * 1024:
                sys.exit(1)
            sha.update(chunk)
            archive.write(chunk)
    if sha.hexdigest() != digest:
        sys.exit(1)
    archive.seek(0)
    with tarfile.open(fileobj=archive, mode='r:gz') as tar:
        member = tar.getmember('antigravity')
        if not member.isfile() or member.size > 400 * 1024 * 1024:
            sys.exit(1)
        with tempfile.NamedTemporaryFile(dir=f"/proc/self/fd/{folder}") as binary:
            shutil.copyfileobj(tar.extractfile(member), binary)
            binary.flush()
            os.fchmod(binary.fileno(), 0o700)
            os.link(binary.name, os.path.basename(target), dst_dir_fd=folder)
`;

export function installAgy(command: string, env: NodeJS.ProcessEnv) {
  const arch = process.arch;
  if (process.platform !== "linux" || (arch !== "x64" && arch !== "arm64"))
    throw new Error("Antigravity CLI requires Linux x64 or arm64.");
  const { url, sha512 } = releases[arch];
  mkdirSync(dirname(command), { recursive: true, mode: 0o700 });
  const result = spawnSync(
    "python3",
    ["-I", "-c", install, url, sha512, command],
    { env, stdio: "ignore", timeout: 120000 },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      "Installation failed. Check Python 3, disk space and access to Google Storage.",
    );
}
