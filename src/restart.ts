import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";

function paths(dataDir: string, create = false) {
  const dir = join(dataDir, ".restart");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const socketPath = join(dir, "run.sock");
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    Buffer.byteLength(socketPath) > 100
  )
    throw new Error("Restart requires a short, owner-only directory.");
  return { socketPath, key: join(dir, "key") };
}

function checkKey(path: string) {
  const key = lstatSync(path, { throwIfNoEntry: false });
  if (
    key &&
    (!key.isFile() ||
      key.uid !== process.getuid?.() ||
      key.nlink !== 1 ||
      key.size !== 32 ||
      (key.mode & 0o777) !== 0o600)
  )
    throw new Error("Unsafe restart authentication file.");
  return key;
}

function auth(file: string, key: Buffer) {
  return createHmac("sha256", key).update(resolve(file)).digest("hex");
}

function sameAuth(header: string | undefined, expected: string) {
  if (typeof header !== "string") return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The request reached the running instance, but no reply confirmed the
 * outcome (timeout or dropped connection). The reload may still finish. */
export class RestartUnknown extends Error {}

/** Another restart is already running in this process. */
export class RestartBusy extends RestartUnknown {}

/** The target bot is busy; the switch was cleanly refused before applying. */
export class SwitchBusy extends Error {}

export interface HarnessSwitchRequest {
  bot: string;
  beforeDigest: string;
  afterDigest: string;
}

const MAX_SWITCH_BODY = 8192;
const SHA256_HEX = /^[0-9a-f]{64}$/;

async function readSwitchRequest(
  req: IncomingMessage,
): Promise<HarnessSwitchRequest | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    if ((size += buf.length) > MAX_SWITCH_BODY) throw new Error("Too large.");
    chunks.push(buf);
  }
  try {
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const { bot, beforeDigest, afterDigest } = raw as Record<string, unknown>;
    if (
      Object.keys(raw).length === 3 &&
      typeof bot === "string" &&
      bot &&
      typeof beforeDigest === "string" &&
      SHA256_HEX.test(beforeDigest) &&
      typeof afterDigest === "string" &&
      SHA256_HEX.test(afterDigest)
    )
      return { bot, beforeDigest, afterDigest };
  } catch {
    return;
  }
}

export async function requestRestart(
  file: string,
  dataDir: string,
  switchRequest?: HarnessSwitchRequest,
): Promise<void> {
  const { socketPath, key } = paths(dataDir);
  if (!checkKey(key)) throw new Error("Restart authentication file missing.");
  const authorization = auth(file, readFileSync(key));
  const body = switchRequest ? JSON.stringify(switchRequest) : undefined;
  const label = switchRequest ? "Harness switch" : "Restart";
  await new Promise<void>((success, fail) => {
    let sent = false;
    const req = request(
      {
        socketPath,
        agent: false,
        method: "POST",
        path: switchRequest ? "/switch" : "/restart",
        headers: body
          ? {
              authorization,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            }
          : { authorization },
      },
      (res) => {
        res.resume();
        if (res.statusCode === 204) success();
        // 409: another reload is running and may read the saved file.
        else if (res.statusCode === 409)
          fail(new RestartBusy("Another restart was already running."));
        else if (res.statusCode === 423)
          fail(new SwitchBusy("The bot is busy."));
        else fail(new Error(`${label} rejected. Check the running Fio logs.`));
      },
    );
    req.on("socket", (socket) => socket.once("connect", () => (sent = true)));
    req.on("error", (error) =>
      fail(
        sent
          ? new RestartUnknown(
              `No ${label.toLowerCase()} reply. Check the running Fio logs.`,
            )
          : error,
      ),
    );
    req.setTimeout(60_000, () =>
      req.destroy(new Error(`${label} timed out. Check the running Fio logs.`)),
    );
    if (body) req.end(body);
    else req.end();
  });
}

export const requestHarnessSwitch = (
  file: string,
  dataDir: string,
  payload: HarnessSwitchRequest,
): Promise<void> => requestRestart(file, dataDir, payload);

export async function listenRestart(
  file: string,
  dataDir: string,
  reload: () => Promise<void>,
  switchHarness?: (request: HarnessSwitchRequest) => Promise<void>,
) {
  const { socketPath, key } = paths(dataDir, true);
  // Only remove an abandoned Unix socket, never another live listener or file.
  const stale = lstatSync(socketPath, { throwIfNoEntry: false });
  if (stale?.isSocket()) {
    const probe = connect(socketPath);
    try {
      await once(probe, "connect");
      throw new Error("Restart socket is already active.");
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ECONNREFUSED" ||
        lstatSync(socketPath).ino !== stale.ino
      )
        throw error;
      unlinkSync(socketPath);
    } finally {
      probe.destroy();
    }
  }
  const secret = randomBytes(32);
  const authorization = auth(file, secret);
  let active: "restart" | "switch" | undefined;
  const server = createServer(async (req, res) => {
    const isSwitch = req.url === "/switch";
    if (
      req.method !== "POST" ||
      (req.url !== "/restart" && !(isSwitch && switchHarness)) ||
      !sameAuth(req.headers.authorization, authorization)
    )
      return res.writeHead(403).end();
    if (active)
      return res.writeHead(isSwitch && active === "switch" ? 423 : 409).end();
    let payload: HarnessSwitchRequest | undefined;
    if (isSwitch) {
      try {
        payload = await readSwitchRequest(req);
      } catch {
        if (!res.destroyed && !res.writableEnded) res.writeHead(400).end();
        return;
      }
      if (!payload) return res.writeHead(400).end();
      if (active) return res.writeHead(active === "switch" ? 423 : 409).end();
    }
    active = isSwitch ? "switch" : "restart";
    try {
      await (isSwitch ? switchHarness!(payload!) : reload());
      res.writeHead(204).end();
    } catch (error) {
      if (error instanceof RestartBusy) res.writeHead(409).end();
      else if (error instanceof SwitchBusy) res.writeHead(423).end();
      else {
        console.error(
          isSwitch
            ? "Harness switch failed. Check configuration and bot state."
            : "Restart failed. Check configuration, credentials and bot startup logs.",
        );
        res.writeHead(500).end();
      }
    } finally {
      active = undefined;
    }
  });
  server.setTimeout(65_000);
  server.listen(socketPath);
  await once(server, "listening");
  try {
    if (checkKey(key)) unlinkSync(key);
    writeFileSync(key, secret, { flag: "wx", mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }
  server.unref();
  return server;
}
