import { createInterface, type Interface } from "node:readline";
import type {
  Channel,
  ChannelSendResult,
  InboundMessage,
  OutboundMedia,
} from "./channel.js";

/**
 * stdin/stdout channel for `fio chat --bot <name>`. Each line is one inbound
 * message in the chat "console"; it goes through the same relay path as
 * Telegram and WhatsApp (queue, sessions, approvals, memory).
 */
export class ConsoleChannel implements Channel {
  readonly id = "console" as const;
  private rl?: Interface;
  private next = 0;
  private readonly runId = Date.now().toString(36);

  constructor(
    private readonly input: NodeJS.ReadableStream = process.stdin,
    private readonly output: NodeJS.WritableStream = process.stdout,
    private readonly onClose?: () => void,
  ) {}

  async start(onMessage: (message: InboundMessage) => Promise<void>) {
    this.rl = createInterface({ input: this.input, terminal: false });
    this.output.write(
      "fio console. Type a message; /help lists commands; Ctrl-D quits.\n",
    );
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      void onMessage({
        channel: "console",
        chatId: "console",
        senderId: "console",
        // Unique per run so the dedupe table never drops a typed line.
        messageId: `${this.runId}-${++this.next}`,
        text: line,
      });
    });
    this.rl.on("close", () => this.onClose?.());
  }

  async stop() {
    this.rl?.close();
  }

  async sendText(_chatId: string, text: string): Promise<ChannelSendResult> {
    this.output.write(`\n${text}\n\n`);
    return {};
  }

  async sendMedia(
    _chatId: string,
    media: OutboundMedia,
  ): Promise<ChannelSendResult> {
    this.output.write(
      `\n[${media.kind}: ${media.filename ?? media.url ?? "attachment"}]\n\n`,
    );
    return {};
  }

  async typing() {
    /* Nothing to show on a terminal. */
  }
}
