import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { documentHtml, type Page } from "./page.js";

export const sizes = {
  desktop: { width: 1080, height: 1440 },
  phone: { width: 390, height: 844 },
};
export type Viewport = keyof typeof sizes;

export async function chromiumBinary() {
  const path = process.env.FIO_BROWSER_BINARY ?? "";
  if (
    process.platform !== "linux" ||
    !process.getuid?.() ||
    !process.geteuid?.()
  )
    throw Error("Browser rendering needs a non-root Linux user.");
  try {
    if (!isAbsolute(path)) throw Error();
    await access(path, constants.X_OK);
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      // Launch the trusted binary directly, not a wrapper that may load extra flags.
      if (!(await file.stat()).isFile()) throw Error();
      const { buffer } = await file.read(Buffer.alloc(4));
      if (buffer.toString("latin1") !== "\x7fELF") throw Error();
    } finally {
      await file.close();
    }
    return path;
  } catch {
    throw Error(
      "Set FIO_BROWSER_BINARY to the absolute path of a trusted Chromium executable (not a wrapper or symlink).",
    );
  }
}

export function launchOptions(binary: string, home: string) {
  // Chromium's own sandbox stays on. Outer namespaces also isolate background
  // traffic and ensure Chromium's helpers die when the namespace init exits.
  return {
    command: "/usr/bin/prlimit",
    args: [
      "--core=0",
      "--cpu=15",
      "--fsize=67108864",
      "--",
      "/usr/bin/setpriv",
      "--no-new-privs",
      "--",
      "/usr/bin/unshare",
      "--user",
      "--map-current-user",
      "--net",
      "--ipc",
      "--pid",
      "--mount-proc",
      "--fork",
      "--kill-child",
      "--",
      binary,
      `--user-data-dir=${join(home, "profile")}`,
      "--headless=new",
      "--remote-debugging-pipe",
      "--no-startup-window",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-breakpad",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--password-store=basic",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
    env: {
      HOME: home,
      TMPDIR: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      XDG_RUNTIME_DIR: home,
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      DBUS_SESSION_BUS_ADDRESS: "disabled:",
      DBUS_SYSTEM_BUS_ADDRESS: "disabled:",
    },
  };
}

// One outstanding request at a time over Chromium's NUL-framed private pipe.
// Bound the entire session (including events); never display debugger replies.
async function* replies(input: Readable) {
  let tail = "",
    left = 10 * 1024 * 1024;
  for await (const chunk of input.setEncoding("utf8")) {
    left -= chunk.length;
    if (left < 0) throw Error("Renderer output too large");
    const packets = (tail + chunk).split("\0");
    tail = packets.pop()!;
    for (const packet of packets) yield JSON.parse(packet);
  }
}

export function pipe(input: Readable, output: Writable) {
  const stream = replies(input);
  let id = 0;
  return async (method: string, params: object, sessionId?: string) => {
    output.write(
      JSON.stringify({ id: ++id, method, params, sessionId }) + "\0",
    );
    for (;;) {
      const { done, value } = await stream.next();
      if (done) throw Error("Renderer exited");
      if (value.id === undefined) continue;
      if (
        value.id !== id ||
        value.sessionId !== sessionId ||
        value.error ||
        !value.result
      )
        throw Error("Renderer request failed");
      return value.result;
    }
  };
}

export async function snapshot(
  call: ReturnType<typeof pipe>,
  page: Page,
  viewport: Viewport,
  slice: number,
) {
  const size = sizes[viewport];
  const { targetId } = await call("Target.createTarget", {
    url: "about:blank",
  });
  const { sessionId } = await call("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  if (!sessionId) throw Error();
  const send = (method: string, params: object = {}) =>
    call(method, params, sessionId);
  await send("Emulation.setScriptExecutionDisabled", { value: true });
  await send("Network.enable");
  await send("Network.setBlockedURLs", { urls: ["*"] });
  await send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await send("Emulation.setDeviceMetricsOverride", {
    ...size,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const { frameTree } = await send("Page.getFrameTree");
  await send("Page.setDocumentContent", {
    frameId: frameTree.frame.id,
    html: documentHtml(page),
  });
  const { cssContentSize } = await send("Page.getLayoutMetrics");
  const slices = Math.ceil(cssContentSize.height / size.height);
  if (!Number.isSafeInteger(slices) || slice < 1 || slice > slices)
    throw Error("Missing slice");
  const { data } = await send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: (slice - 1) * size.height, ...size, scale: 1 },
  });
  if (typeof data !== "string") throw Error("Invalid snapshot");
  const png = Buffer.from(data, "base64");
  if (
    png.length > 6 * 1024 * 1024 ||
    png.subarray(0, 16).toString("hex") !==
      "89504e470d0a1a0a0000000d49484452" ||
    png.readUInt32BE(16) !== size.width ||
    png.readUInt32BE(20) !== size.height ||
    png.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
  )
    throw Error("Invalid snapshot");
  return { png, slices };
}

export async function render(
  binary: string,
  page: Page,
  viewport: Viewport,
  slice: number,
) {
  const home = await mkdtemp(resolve(tmpdir(), "fio-browser-"));
  try {
    const { command, args, env } = launchOptions(binary, home);
    const child = spawn(command, args, {
      cwd: home,
      env,
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    const output = child.stdio[3] as Writable,
      input = child.stdio[4] as Readable;
    const closed = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    let stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      output?.destroy();
      input?.destroy();
    }
    child.once("error", stop);
    child.once("exit", stop);
    input?.on("error", stop);
    output?.on("error", stop);
    const timer = setTimeout(stop, 15000);
    const signals = ["SIGINT", "SIGTERM", "SIGHUP", "exit"] as const;
    for (const event of signals) process.once(event, stop);
    try {
      return await snapshot(pipe(input, output), page, viewport, slice);
    } finally {
      clearTimeout(timer);
      stop();
      await closed;
      for (const event of signals) process.off(event, stop);
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
