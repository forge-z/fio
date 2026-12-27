import type { BotConfig } from "../config.js";
import type { ChatState } from "../relay/types.js";
import type { Channel, InboundMessage } from "./channel.js";

/** Only a live prompt for the private owner can start this indicator. Never
 * infer progress from session history, titles, or unsolicited ACP updates. */
export function telegramTurnStatus(
  bot: BotConfig,
  channel: Channel,
  chat: ChatState,
  batch: InboundMessage[],
  signal: AbortSignal,
  now: () => number,
) {
  const config = bot.channel;
  const turn = chat.turn;
  const botId = channel.telegramBotId;
  const { chatId, threadId } = chat;
  if (
    channel.id !== "telegram" ||
    !channel.showTurnStatus ||
    !turn ||
    !botId ||
    config?.type !== "telegram" ||
    !config.turnStatus ||
    !batch.length ||
    !batch.every(
      (m) =>
        m.channel === "telegram" &&
        m.telegramBotId === botId &&
        m.senderId === chatId &&
        m.chatId === chatId &&
        m.threadId === threadId &&
        !m.forwarded &&
        !m.reaction &&
        !m.unsupported &&
        m.callbackData === undefined,
    )
  )
    return;

  return channel
    .showTurnStatus(chatId, signal, threadId, () => {
      if (
        signal.aborted ||
        chat.turn !== turn ||
        turn.stopped ||
        turn.finished ||
        bot.channel !== config ||
        !config.turnStatus ||
        channel.telegramBotId !== botId ||
        config.allowedUserIds.length !== 1 ||
        String(config.allowedUserIds[0]) !== chatId
      )
        return;
      const quiet = config.statusQuietHours;
      if (quiet) {
        const hour = Number(
          new Intl.DateTimeFormat("en", {
            timeZone: bot.timezone,
            hour: "2-digit",
            hourCycle: "h23",
          }).format(now()),
        );
        if (
          quiet.start < quiet.end
            ? hour >= quiet.start && hour < quiet.end
            : hour >= quiet.start || hour < quiet.end
        )
          return;
      }
      return { calls: turn.tools ?? 0, waiting: !!chat.approval };
    })
    .catch(() => undefined);
}
