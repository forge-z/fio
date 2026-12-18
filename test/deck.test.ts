import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { stringify } from "yaml";
import { createDeckRelay } from "../src/deck/relay.js";
import { DeckState, reportDeck, saveDeckSettings } from "../src/deck/state.js";
import { test } from "node:test";
import { FAKE_AGENT, TSX, prompts, withDir } from "./helpers.js";

const credential = "x".repeat(48);
const cli = join(import.meta.dirname, "../dist/main.js");

async function until<T>(read: () => T | undefined | false) {
  const deadline = Date.now() + 10_000;
  do {
    const result = read();
    if (result) return result;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for Deck state");
}

class Mac {
  private readonly frames: Record<string, unknown>[] = [];
  private id = 0;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) =>
      this.frames.push(JSON.parse(data.toString())),
    );
    socket.on("error", () => {});
  }

  async request(method: string, params: object) {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return this.wait((frame) => frame.id === id);
  }

  event(
    method: string,
    check: (params: Record<string, unknown>) => boolean = () => true,
  ) {
    return this.wait(
      (frame) =>
        frame.method === method &&
        check(frame.params as Record<string, unknown>),
    );
  }

  private wait(match: (frame: Record<string, unknown>) => boolean) {
    return until(() => {
      const index = this.frames.findIndex(match);
      if (index !== -1) return this.frames.splice(index, 1)[0];
    });
  }
}

test("Deck codes are scoped, one-use and expire; revocation is persistent", () =>
  withDir("fio-deck-state-", async (dir) => {
    const state = new DeckState(dir);
    try {
      const code = state.issueCode("fio", 0).split(".")[1];
      assert.equal(state.pair("other", code, "Mac", 0), undefined);
      assert.equal(state.pair("fio", code, "Mac", 300_000), undefined);
      const fresh = state.issueCode("fio").split(".")[1];
      const paired = state.pair("fio", fresh, "Mac")!;
      assert.equal(state.pair("fio", fresh, "Mac"), undefined);
      assert.deepEqual(
        state.devices().map((device) => ({ ...device })),
        [paired.device],
      );
      assert.equal(state.device("other", paired.token), undefined);
      assert.equal(state.revoke(paired.device.id), true);
      assert.equal(state.revoke(paired.device.id), false);
      assert.equal(state.device("fio", paired.token), undefined);
    } finally {
      state.close();
    }
  }));

test(
  "Deck pairs, reconnects and runs real fio turns over a local TLS relay",
  { timeout: 45_000 },
  () =>
    withDir("fio-deck-e2e-", async (dir) => {
      const key = join(dir, "key.pem");
      const cert = join(dir, "cert.pem");
      const ssl = spawnSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=IP:127.0.0.1",
        ],
        { encoding: "utf8" },
      );
      assert.equal(ssl.status, 0, ssl.stderr);
      const ca = readFileSync(cert);
      const relay = createDeckRelay(new Map([["fio", credential]]), {
        cert: ca,
        key: readFileSync(key),
      });
      await new Promise<void>((resolve) =>
        relay.server.listen(0, "127.0.0.1", resolve),
      );
      const address = relay.server.address();
      assert.ok(address && typeof address !== "string");
      const url = `wss://127.0.0.1:${address.port}/v1/deck`;
      const data = join(dir, "data");
      const file = join(dir, "fio.yaml");
      const env = {
        ...process.env,
        FIO_DATA_DIR: data,
        NODE_EXTRA_CA_CERTS: cert,
      };
      mkdirSync(join(dir, "work"));
      writeFileSync(
        file,
        stringify({
          bots: [
            {
              name: "desk",
              deck: true,
              agent: {
                command: process.execPath,
                args: ["--import", TSX, FAKE_AGENT],
                cwd: join(dir, "work"),
                env: { FAKE_AGENT_LOG: join(dir, "agent.jsonl") },
              },
            },
            {
              name: "hidden",
              teams: ["internal"],
              agent: { command: process.execPath },
            },
          ],
        }),
      );
      const child = spawn(process.execPath, [cli, "run", "--config", file], {
        env,
      });
      let output = "";
      child.stdout.on("data", (data) => {
        output += data;
      });
      child.stderr.on("data", (data) => {
        output += data;
      });
      const exit = once(child, "exit");
      const sockets: WebSocket[] = [];
      async function mac() {
        const socket = new WebSocket(url, { ca });
        sockets.push(socket);
        const client = new Mac(socket);
        await once(socket, "open", { signal: AbortSignal.timeout(8000) });
        return client;
      }
      let state: DeckState | undefined;
      try {
        await until(
          () =>
            reportDeck(data).status === "disabled" &&
            output.includes("started (deck channel)"),
        );
        const offline = await mac();
        assert.deepEqual(
          (
            await offline.request("session.open", {
              serverId: "fio",
              token: "z".repeat(48),
            })
          ).error,
          {
            code: -32003,
            message: "Server unavailable or connection limit reached",
          },
        );
        const settings = { enabled: true, url, serverId: "fio", credential };
        saveDeckSettings(data, { ...settings, credential: "a".repeat(48) });
        await until(() => reportDeck(data).lastError?.includes("rejected"));
        saveDeckSettings(data, settings);
        await until(() => reportDeck(data).status === "connected");
        state = new DeckState(data);
        const code = state.issueCode("fio").split(".")[1];
        const first = await mac();
        const paired = await first.request("session.pair", {
          serverId: "fio",
          code,
          label: "Test Mac",
        });
        const { token, device } = paired.result as {
          token: string;
          device: { id: string };
        };
        const reused = await mac();
        assert.deepEqual(
          (
            await reused.request("session.pair", {
              serverId: "fio",
              code,
              label: "Replay",
            })
          ).error,
          { code: -32002, message: "Invalid, used or expired pairing code" },
        );
        assert.ok((await first.request("bots.list", {})).error);
        assert.deepEqual((await first.request("bots.list", { token })).result, {
          items: [
            { id: "desk", name: "desk", label: "desk", status: "online" },
          ],
        });
        const report = spawnSync(
          process.execPath,
          [cli, "doctor", "--json", "--config", file],
          { env, encoding: "utf8" },
        );
        assert.equal(report.status, 0, report.stderr);
        assert.deepEqual(JSON.parse(report.stdout).deck, {
          status: "connected",
          pairedDevices: 1,
        });
        assert.ok(
          !report.stdout.includes(token) && !report.stdout.includes(credential),
        );
        const create = async () =>
          (
            (await first.request("chats.create", { token, botId: "desk" }))
              .result as { chat: { id: string } }
          ).chat.id;
        const chatId = await create();
        const otherId = await create();
        assert.match(chatId, /^deck:[a-f0-9-]{36}$/);
        assert.notEqual(chatId, otherId);
        const request = {
          token,
          chatId,
          clientMessageId: "hello_1",
          text: "hello over Deck",
        };
        await first.request("messages.send", request);
        const complete = ({ status }: Record<string, unknown>) =>
          status === "completed";
        const assistant = ({ message }: Record<string, unknown>) =>
          (message as { role: string }).role === "assistant";
        assert.match(
          JSON.stringify(await first.event("message.added", assistant)),
          /reply 1 to: hello over Deck/,
        );
        await first.event("turn.status", complete);
        const closed = once(first.socket, "close");
        first.socket.close();
        await closed;
        const next = await mac();
        assert.deepEqual(
          (await next.request("session.open", { serverId: "fio", token }))
            .result,
          { device: { ...state.devices()[0] } },
        );
        const retry = await next.request("messages.send", request);
        assert.equal((retry.result as { duplicate: boolean }).duplicate, true);
        assert.equal(prompts(dir).length, 1);
        const recovered = (
          await next.request("messages.list", { token, chatId })
        ).result as {
          items: { seq: number; role: string; status: string; text: string }[];
        };
        assert.deepEqual(
          recovered.items.map(({ role }) => role),
          ["user", "assistant"],
        );
        assert.equal(recovered.items[0].status, "completed");
        assert.match(recovered.items[1].text, /hello over Deck/);
        const page = (
          await next.request("messages.list", {
            token,
            chatId,
            cursor: recovered.items[0].seq,
          })
        ).result as { items: unknown[] };
        assert.deepEqual(page.items, [recovered.items[1]]);
        assert.deepEqual(
          (await next.request("messages.list", { token, chatId: otherId }))
            .result,
          { items: [], nextCursor: null, turn: null, approval: null },
        );
        const chats = (
          await next.request("chats.list", { token, botId: "desk" })
        ).result as { items: { id: string }[] };
        assert.deepEqual(
          chats.items.map(({ id }) => id),
          [chatId, otherId],
        );

        await next.request("messages.send", {
          ...request,
          clientMessageId: "permission",
          text: "PERMISSION",
        });
        const { approvalId, turnId } = (await next.event("approval.requested"))
          .params as { approvalId: number; turnId: number };
        const current = (await next.request("messages.list", { token, chatId }))
          .result as { approval: { approvalId: number } };
        assert.equal(current.approval.approvalId, approvalId);
        assert.deepEqual(
          (
            await next.request("messages.send", {
              ...request,
              clientMessageId: "busy",
            })
          ).error,
          { code: -32005, message: "Chat already has an active turn" },
        );
        assert.deepEqual(
          (
            await next.request("approval.respond", {
              token,
              chatId,
              approvalId,
              optionId: "allow",
            })
          ).result,
          { accepted: true },
        );
        assert.deepEqual(
          (
            await next.request("approval.respond", {
              token,
              chatId,
              approvalId,
              optionId: "allow",
            })
          ).result,
          { accepted: false },
        );
        await next.event("approval.resolved");
        assert.match(
          JSON.stringify(await next.event("message.added", assistant)),
          /permission: selected allow/,
        );
        await next.event("turn.status", complete);
        await next.request("messages.send", {
          ...request,
          clientMessageId: "cancel",
          text: "PERMISSION",
        });
        const pending = (await next.event("approval.requested")).params as {
          turnId: number;
        };
        assert.notEqual(pending.turnId, turnId);
        assert.deepEqual(
          (
            await next.request("turn.cancel", {
              token,
              chatId,
              turnId: pending.turnId,
            })
          ).result,
          { cancelled: true },
        );
        await next.event("turn.status", ({ status }) => status === "cancelled");
        assert.equal(
          new Set(prompts(dir).map(({ params }) => params.sessionId)).size,
          1,
        );
        const alsoRevoked = await mac();
        assert.ok(
          (
            await alsoRevoked.request("session.open", {
              serverId: "fio",
              token,
            })
          ).result,
        );
        const unaffected = await mac();
        const otherToken = (
          (
            await unaffected.request("session.pair", {
              serverId: "fio",
              code: state.issueCode("fio").split(".")[1],
              label: "Another Mac",
            })
          ).result as { token: string }
        ).token;
        const closeSignal = AbortSignal.timeout(5000);
        const closes = [next, alsoRevoked].map(({ socket }) =>
          once(socket, "close", { signal: closeSignal }),
        );
        assert.equal(state.revoke(device.id), true);
        for (const [code, reason] of await Promise.all(closes)) {
          assert.equal(code, 1008);
          assert.equal(String(reason), "Authentication failed");
        }
        assert.ok(
          (await unaffected.request("bots.list", { token: otherToken })).result,
        );
        const revoked = await mac();
        assert.deepEqual(
          (await revoked.request("session.open", { serverId: "fio", token }))
            .error,
          {
            code: -32001,
            message: "Invalid or revoked credential",
          },
        );
      } catch (error) {
        throw new Error(`${String(error)}\nfio output:\n${output}`, {
          cause: error,
        });
      } finally {
        state?.close();
        for (const socket of sockets) socket.terminate();
        child.kill("SIGTERM");
        await exit;
        await relay.close();
      }
    }),
);
