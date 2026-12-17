import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChannelOffline,
  type Channel,
  type ChannelId,
  type InboundMessage,
  type OutboundMedia,
} from "../src/channels/channel.js";
import { botDefaults, type BotConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";

export const FAKE_AGENT = fileURLToPath(
  new URL("./fixtures/fake-agent.ts", import.meta.url),
);
export const TSX = import.meta.resolve("tsx");

export async function withDir(
  prefix: string,
  run: (dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface Sent {
  chatId: string;
  text: string;
  replyTo?: string;
}

/** In-memory channel: records what the relay sends; tests push inbound. */
export class FakeChannel implements Channel {
  readonly sent: Sent[] = [];
  typings = 0;
  offline = false;
  private onMessage?: (message: InboundMessage) => Promise<void>;
  private next = 0;
  constructor(readonly id: ChannelId = "telegram") {}

  async start(onMessage: (message: InboundMessage) => Promise<void>) {
    this.onMessage = onMessage;
  }

  async stop() {
    this.onMessage = undefined;
  }

  async sendText(chatId: string, text: string, context?: { replyTo?: string }) {
    if (this.offline) throw new ChannelOffline();
    this.sent.push({ chatId, text, replyTo: context?.replyTo });
    return { messageId: `out${++this.next}` };
  }

  async sendMedia(chatId: string, media: OutboundMedia) {
    if (this.offline) throw new ChannelOffline();
    this.sent.push({ chatId, text: `[media ${media.kind}]` });
    return {};
  }

  async typing() {
    this.typings += 1;
  }

  /** Delivers one inbound text as if the platform sent it. */
  async push(text: string, chatId = "42", id?: string) {
    if (!this.onMessage) throw new Error("channel not started");
    await this.onMessage({
      channel: this.id,
      chatId,
      senderId: chatId,
      messageId: id ?? `in${++this.next}`,
      text,
    });
  }

  texts() {
    return this.sent.map((item) => item.text);
  }

  async waitFor(match: RegExp, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.sent.find((item) => match.test(item.text));
      if (found) return found;
      if (Date.now() > deadline)
        throw new Error(
          `timed out waiting for ${match}; sent: ${JSON.stringify(this.texts())}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

export interface AgentLogLine {
  pid: number;
  method: string;
  params: Record<string, unknown> & {
    sessionId?: string;
    prompt?: Array<{ type: string; text?: string }>;
  };
}

export function readAgentLog(dir: string): AgentLogLine[] {
  const file = join(dir, "agent.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentLogLine);
}

export function prompts(dir: string) {
  return readAgentLog(dir).filter((line) => line.method === "session/prompt");
}

export function promptText(line: AgentLogLine) {
  return (line.params.prompt ?? []).map((block) => block.text ?? "").join("");
}

/** A bot whose agent is the fake ACP agent, with its files under `dir`. */
export function fakeBot(
  dir: string,
  overrides: Partial<BotConfig> = {},
  agentEnv: Record<string, string> = {},
): BotConfig {
  const base = botDefaults("test", dir);
  return {
    ...base,
    channel: {
      type: "telegram",
      tokenEnv: "BOT_TOKEN",
      allowedUserIds: [42, 100, 200, 1001, 2002],
    },
    timezone: "UTC",
    ...overrides,
    agent: {
      ...base.agent,
      command: process.execPath,
      args: ["--import", TSX, FAKE_AGENT],
      cwd: dir,
      env: {
        FAKE_AGENT_LOG: join(dir, "agent.jsonl"),
        FAKE_AGENT_STATE: join(dir, "agent-state"),
        ...agentEnv,
      },
      ...overrides.agent,
    },
  };
}

export interface Harness {
  relay: Relay;
  channel: FakeChannel;
  store: Store;
  clock: { now: number };
  logs: string[];
  close(): Promise<void>;
}

/** 2026-12-12 20:15 UTC. */
export const T0 = Date.UTC(2026, 11, 12, 20, 15, 0);

export async function harness(
  dir: string,
  bot: BotConfig,
  options: {
    store?: Store;
    clock?: { now: number };
    env?: Record<string, string>;
    soul?: string;
  } = {},
): Promise<Harness> {
  const store = options.store ?? new Store(join(dir, "fio.sqlite"));
  assert.ok(bot.channel);
  const channel = new FakeChannel(
    bot.channel.type === "whatsapp_agent" ? "whatsapp" : bot.channel.type,
  );
  const clock = options.clock ?? { now: T0 };
  const logs: string[] = [];
  const line = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  const relay = new Relay({
    bot,
    channel,
    store,
    now: () => clock.now,
    env: options.env,
    soul: options.soul,
    log: { info: line, warn: line, error: line },
  });
  await relay.start();
  return {
    relay,
    channel,
    store,
    clock,
    logs,
    close: async () => {
      await relay.stop();
      if (!options.store) store.close();
    },
  };
}
