import { parseConfig } from "../src/config.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Store } from "../src/store.js";
import { Relay } from "../src/relay.js";
import {
  WhatsAppAgentGateway,
  WHATSAPP_AGENT_DEFAULTS,
} from "../src/channels/whatsapp-agent.js";
import { fakeBot } from "./helpers.js";
export const owner = "user:Owner123",
  other = "user:Other123";
export function fixture(
  dir: string,
  env: Record<string, string> = {},
  managed?: { file: string; dataDir: string; env: NodeJS.ProcessEnv },
) {
  const config = {
    ...WHATSAPP_AGENT_DEFAULTS,
    allowedUsers: [] as string[],
    readReceipts: false,
    type: "whatsapp_agent" as const,
  };
  const load = () =>
    parseConfig(readFileSync(managed!.file, "utf8"), {
      baseDir: dir,
      env: managed!.env,
      configFile: managed!.file,
    }).bots[0];
  const bot = managed
    ? load()
    : fakeBot(dir, { channel: config }, { FAKE_OPTIONS: "yes", ...env });
  let now = Date.now(),
    id = 0,
    inbox: object[] = [];
  const payloads: Record<string, unknown>[] = [];
  const texts: string[] = [],
    to: string[] = [];
  const log = { info() {}, error() {}, warn() {} };
  const failures: number[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).includes("/updates"))
      return Response.json({
        object: "whatsapp_agent_platform",
        next_offset: id,
        entry: [
          {
            changes: [
              { field: "messages", value: { messages: inbox.splice(0) } },
            ],
          },
        ],
      });
    if (String(url).endsWith("/messages")) {
      const b = JSON.parse(String(init?.body));
      payloads.push(b);
      texts.push(b.text.body);
      to.push(b.to);
      if (failures.length)
        return new Response(null, { status: failures.shift() });
      return Response.json({ messages: [{ id: "wamid.out" + texts.length }] });
    }
    return Response.json({ success: true });
  };
  const hooks: {
    beforeCommit?: () => Promise<void>;
    beforeSleep?: () => Promise<void>;
  } = {};
  async function start(token = "synthetic") {
    const channel = new WhatsAppAgentGateway({
      config,
      stateDir: join(dir, "wa"),
      token,
      fetchImpl,
      autoPoll: false,
      now: () => now,
      sleep: async (ms) => {
        if (hooks.beforeSleep) await hooks.beforeSleep();
        now += ms;
      },
      log,
    });
    const store = new Store(join(managed?.dataDir ?? dir, "fio.sqlite"));
    const relay: Relay = new Relay({
      bot,
      env: managed?.env,
      harness: managed
        ? {
            configFile: managed.file,
            restart: async (request) => {
              await hooks.beforeCommit?.();
              await relay.switchHarness(load().agent, undefined, request);
            },
          }
        : undefined,
      channel,
      store,
      log,
      now: () => now,
    });
    await relay.start();
    await relay.idle();
    async function poll(body: string, from = owner) {
      inbox.push({
        from,
        id: "wamid." + ++id,
        type: "text",
        timestamp: String(Math.floor(now / 1000) + 1),
        text: { body },
      });
      await channel.pollOnce();
    }
    async function say(body: string, from = owner) {
      const n = texts.length;
      await poll(body, from);
      await relay.idle();
      return texts.slice(n).join("\n");
    }
    return {
      poll,
      say,
      async react(target: string, emoji: string, from = owner) {
        inbox.push({
          from,
          id: "wamid." + ++id,
          type: "reaction",
          timestamp: String(Math.floor(now / 1000) + 1),
          reaction: { message_id: target, emoji },
        });
        await channel.pollOnce();
        await relay.idle();
      },
      store,
      relay,
      async close() {
        await relay.stop();
        store.close();
      },
    };
  }
  return {
    start,
    texts,
    payloads,
    to,
    config,
    bot,
    hooks,
    failures,
    advance: () => {
      now += 61000;
    },
    advanceTo: (time: number) => {
      now = Math.max(now, time);
    },
  };
}
