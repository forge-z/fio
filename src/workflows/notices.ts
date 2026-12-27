import type { Channel, Logger } from "../channels/channel.js";
import type { BotConfig } from "../config.js";
import { tryNotice, type Storage } from "./store.js";
import { owner, pairing } from "./watch.js";

interface Host extends Storage {
  bot: BotConfig;
  channel: Channel;
  stop: AbortSignal;
  busy(): boolean;
  now(): number;
  log: Logger;
}

function daytime(bot: BotConfig, now: number) {
  if (bot.channel?.type !== "telegram") return false;
  const hour = Number(
    new Intl.DateTimeFormat("en", {
      timeZone: bot.timezone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );
  if (hour < 8 || hour >= 20) return false;
  const quiet = bot.channel.statusQuietHours;
  if (!quiet) return true;
  return quiet.start < quiet.end
    ? hour < quiet.start || hour >= quiet.end
    : hour < quiet.start && hour >= quiet.end;
}

export async function checkNotices(host: Host) {
  const { bot, channel, stop } = host;
  const { name } = bot;
  const id = owner(bot);
  const botId = channel.telegramBotId;
  if (stop.aborted || !id || !botId || !/^[1-9]\d*$/.test(botId)) return;
  const ready = () =>
    !host.busy() &&
    !stop.aborted &&
    bot.name === name &&
    owner(bot) === id &&
    channel.id === "telegram" &&
    channel.telegramBotId === botId &&
    daytime(bot, host.now());
  try {
    if (!ready()) return;
    await tryNotice(
      host,
      name,
      pairing(name, botId, id),
      host.now,
      ready,
      (count) =>
        channel.sendText(
          String(id),
          `New workflow items for review: ${count}. Check fio workflows brief locally.`,
          { literal: true, trackReaction: false },
        ),
    );
  } catch {
    host.log.warn(
      "Workflow notice check or delivery failed. Claimed notices are not retried.",
    );
  }
}

export function startWorkflowNotices(host: Host) {
  if (!owner(host.bot) || !host.channel.telegramBotId || host.stop.aborted)
    return;
  const timer = setInterval(() => void checkNotices(host), 5 * 60_000);
  timer.unref();
  host.stop.addEventListener("abort", () => clearInterval(timer), {
    once: true,
  });
}
