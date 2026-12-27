import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
export const version = "1.0.166";
export const digest =
  "bb1ca1f22ea3b10be89a305e285f00e2469d2fe83b7f41a3fcd6625e26b44712";
export const executable = process.env.FIO_OFFICE_BINARY ?? "";
export function check(bytes: Buffer) {
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    createHash("sha256").update(bytes).digest("hex") !== digest
  )
    throw Error("Unsupported or unverified OfficeCLI");
}
export async function readRegular(file: string, max: number) {
  const f = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = await f.stat();
    if (!s.isFile() || !s.size || s.size > max) throw Error("File rejected");
    const b = Buffer.alloc(s.size);
    let at = 0;
    while (at < b.length) {
      const r = await f.read(b, at, b.length - at, at);
      if (!r.bytesRead) throw Error("Short read");
      at += r.bytesRead;
    }
    return b;
  } finally {
    await f.close();
  }
}
// Linux x86-64 classic BPF. Refuse alternate ABIs, socket operations, ptrace,
// namespace/mount operations, kernel keyrings, cross-process memory and io_uring.
function filter() {
  const blocks: Buffer[] = [];
  function op(code: number, k: number, yes = 0, no = 0) {
    const b = Buffer.alloc(8);
    b.writeUInt16LE(code);
    b[2] = yes;
    b[3] = no;
    b.writeUInt32LE(k, 4);
    blocks.push(b);
  }
  op(32, 4);
  op(21, 0xc000003e, 1);
  op(6, 0);
  op(32, 0);
  op(53, 0x40000000, 0, 1);
  op(6, 0);
  for (const n of [
    41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 57, 58, 62, 101, 109,
    112, 155, 165, 166, 200, 248, 249, 250, 272, 298, 304, 308, 310, 311, 312,
    321, 323, 424, 425, 426, 427, 434, 438,
  ]) {
    op(21, n, 0, 1);
    op(6, 0x50001);
  }
  op(6, 0x7fff0000);
  return Buffer.concat(blocks);
}
const rw =
  "write-file,read-file,read-dir,remove-dir,remove-file,make-dir,make-reg,refer,truncate";
const runFile = promisify(execFile);
export async function isolated<T>(
  file: string,
  signal: AbortSignal | undefined,
  fn: (work: string, run: (...args: string[]) => Promise<string>) => Promise<T>,
) {
  const bytes = await readRegular(file, 36000000);
  check(bytes);
  const dir = await mkdtemp("/tmp/of-");
  try {
    const bin = join(dir, "officecli"),
      policy = join(dir, "policy"),
      work = join(dir, "work");
    await mkdir(work, { mode: 0o700 });
    await writeFile(bin, bytes, { mode: 0o500, flag: "wx" });
    await writeFile(policy, filter(), { mode: 0o400, flag: "wx" });
    const rules = [
      "--no-new-privs",
      "--landlock-access",
      "fs:" + rw + ",execute,make-char,make-block,make-sock,make-fifo,make-sym",
    ];
    const allow = (access: string, path: string) =>
      rules.push("--landlock-rule", "path-beneath:" + access + ":" + path);
    allow("read-file,execute", "/lib64/ld-linux-x86-64.so.2");
    allow(rw, work);
    allow("execute,read-file", bin);
    for (const path of [
      "/usr/lib",
      "/usr/share/zoneinfo",
      "/sys/devices/system/cpu",
    ])
      allow("read-file,read-dir", path);
    for (const path of [
      "/proc/self/maps",
      "/proc/self/status",
      "/proc/meminfo",
      "/proc/cpuinfo",
      "/dev/null",
      "/dev/urandom",
      "/etc/ld.so.cache",
      "/etc/localtime",
    ])
      allow("read-file", path);
    const run = async (...args: string[]) => {
      const r = await runFile(
        "/usr/bin/prlimit",
        [
          "--core=0",
          "--cpu=15",
          "--fsize=52428800",
          "--",
          "/usr/bin/setpriv",
          ...rules,
          "--seccomp-filter",
          policy,
          bin,
          ...args,
        ],
        {
          cwd: work,
          timeout: 20000,
          killSignal: "SIGKILL",
          maxBuffer: 256 * 1024,
          signal,
          env: {
            PATH: "/usr/bin",
            HOME: work,
            DOTNET_BUNDLE_EXTRACT_BASE_DIR: join(work, ".net"),
            TMPDIR: work,
            LANG: "C.UTF-8",
            DOTNET_EnableDiagnostics: "0",
            DOTNET_PROCESSOR_COUNT: "2",
            DOTNET_GCHeapHardLimit: "20000000",
            DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1",
            OFFICECLI_SKIP_UPDATE: "1",
            OFFICECLI_NO_AUTO_INSTALL: "1",
            OFFICECLI_NO_AUTO_RESIDENT: "1",
          },
        },
      );
      return r.stdout;
    };
    return await fn(work, run);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
