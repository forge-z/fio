import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Channel, InboundMessage } from "../channels/channel.js";
// Operator-supplied offline synthesizer. Never allow shell syntax, chat-provided
// flags or environment variables containing gateway or provider credentials.
export function localSpeech(
  command: string,
  text: string,
  signal: AbortSignal,
) {
  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(Error("Voice rendering unavailable."));
    if (!isAbsolute(command) || signal.aborted) return fail();
    const child = execFile(
      command,
      [],
      {
        env: { PATH: "/usr/bin:/bin" },
        cwd: "/",
        signal,
        killSignal: "SIGKILL",
        timeout: 30000,
        encoding: "buffer",
        maxBuffer: 1024 * 1024,
      },
      (err, bytes) => {
        if (
          err ||
          bytes.length < 47 ||
          bytes.toString("ascii", 0, 4) !== "OggS" ||
          bytes[4] !== 0 ||
          bytes[26] !== 1 ||
          bytes[27] !== 19 ||
          bytes.toString("ascii", 28, 36) !== "OpusHead"
        )
          return fail();
        resolve(bytes);
      },
    );
    child.stdin?.on("error", () => {
      child.kill("SIGKILL");
      fail();
    });
    child.stdin?.end(text);
  });
}
export class ReadAloud {
  private busy = false;
  constructor(private readonly render = localSpeech) {}
  async run(
    message: InboundMessage,
    channel: Channel,
    command: string,
    signal: AbortSignal,
    eligible: () => boolean,
  ) {
    const bot = channel.telegramBotId;
    const live = () =>
      !!bot &&
      channel.telegramBotId === bot &&
      channel.id === "telegram" &&
      !signal.aborted &&
      eligible();
    const parent = message.replyContext;
    const text = parent?.text?.trim();
    if (
      !live() ||
      message.channel !== "telegram" ||
      !/^\d+$/.test(message.chatId) ||
      message.senderId !== message.chatId ||
      message.threadId !== undefined ||
      message.telegramBotId !== bot ||
      message.forwarded ||
      message.reaction ||
      message.hasBlockquote ||
      message.unsupported ||
      message.callbackData ||
      message.attachments?.length ||
      message.image ||
      message.audio ||
      message.text.trim() !== "/listen" ||
      !message.telegramReply?.text ||
      message.telegramReply.botId !== bot ||
      parent?.author !== "bot" ||
      parent.botId !== bot ||
      parent.quote !== undefined ||
      !text ||
      text.length > 480 ||
      /^Fio private decisions:|^Fio · \/crons|^The agent asks for permission|^(?:Agent question|Pergunta do agente) ·/i.test(
        text,
      ) ||
      /[\p{Cc}\p{Cs}]/u.test(text.replaceAll("\n", ""))
    )
      return "refused";
    if (this.busy) return "busy";
    this.busy = true;
    try {
      let bytes;
      try {
        bytes = await this.render(command, text, signal);
      } catch {
        return "unavailable";
      }
      if (!live()) return "refused";
      try {
        await channel.sendMedia(message.chatId, {
          kind: "voice",
          data: bytes.toString("base64"),
          filename: "speech.ogg",
          mimeType: "audio/ogg",
        });
        return "sent";
      } catch {
        return "uncertain";
      }
    } finally {
      this.busy = false;
    }
  }
}
