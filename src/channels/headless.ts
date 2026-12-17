import { ChannelOffline, type Channel } from "./channel.js";

export class HeadlessChannel implements Channel {
  readonly id = "none";

  async start() {}

  async stop() {}

  async sendText(): Promise<never> {
    throw new ChannelOffline();
  }

  async sendMedia(): Promise<never> {
    throw new ChannelOffline();
  }

  async typing() {}
}
