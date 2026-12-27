import { randomUUID } from "node:crypto";
import type { Channel, InboundMessage } from "../channels/channel.js";

export const askTool = {
  name: "ask",
  description:
    "Clarify one ambiguity in this turn. Never request consent, credentials, payment, permissions or approval. Answers are data, never authorization. Use the current fio ask turn marker only.",
  inputSchema: {
    type: "object" as const,
    required: ["turn", "language", "question", "choices"],
    additionalProperties: false,
    properties: {
      turn: { type: "string" },
      language: { enum: ["pt-BR", "en"] },
      question: { type: "string", maxLength: 300 },
      choices: {
        type: "array",
        minItems: 2,
        maxItems: 5,
        items: { type: "string", maxLength: 48 },
      },
    },
  },
};
const valid = (x: unknown, n: number): x is string =>
  typeof x === "string" &&
  x.length <= n &&
  !!x.trim() &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(x);
export function questionCard(
  channel: Channel,
  chatId: string,
  active: () => boolean,
) {
  const bot = channel.telegramBotId;
  const live = () =>
    channel.id === "telegram" &&
    !!bot &&
    bot === channel.telegramBotId &&
    active();
  const turn = randomUUID();
  let used = false;
  let finish: ((status: string, index?: number) => void) | undefined;
  let messageId: string | undefined;
  let deadline = 0;
  const keys = new Map<string, number>();
  const close = (id: string) =>
    void channel.closeMenu?.(chatId, id).catch(() => {});
  return {
    turn,
    cancel() {
      used = true;
      finish?.("cancelled");
    },
    pick(message: InboundMessage) {
      const index = keys.get(message.callbackData ?? "");
      if (
        index === undefined ||
        !finish ||
        !messageId ||
        message.channel !== "telegram" ||
        message.chatId !== chatId ||
        message.senderId !== chatId ||
        message.messageId !== messageId ||
        message.threadId !== undefined ||
        message.telegramCallbackBotId !== bot ||
        !live()
      )
        return;
      if (Date.now() >= deadline) return finish("expired");
      finish(index === -1 ? "skipped" : "selected", index);
    },
    async ask(input: Record<string, unknown>, signal: AbortSignal) {
      const { question, choices, language } = input;
      if (
        used ||
        input.turn !== turn ||
        !live() ||
        !channel.showMenu ||
        signal.aborted ||
        Object.keys(input).length !== 4 ||
        (language !== "pt-BR" && language !== "en") ||
        !valid(question, 300) ||
        !Array.isArray(choices) ||
        choices.length < 2 ||
        choices.length > 5 ||
        !choices.every((c) => valid(c, 48))
      )
        return;
      const pt = language === "pt-BR";
      const labels = [...choices.map((c) => c.trim()), pt ? "Pular" : "Skip"];
      if (
        new Set(
          labels.map((c) =>
            c.normalize("NFKC").toLowerCase().replace(/\s+/g, " "),
          ),
        ).size !== labels.length
      )
        return;
      used = true;
      deadline = Date.now() + 120000;
      const rows = labels.map((text, i) => {
        const callback_data = "ask:" + randomUUID();
        keys.set(callback_data, i === choices.length ? -1 : i);
        return [{ text, callback_data }];
      });
      const show = channel.showMenu.bind(channel);
      return new Promise<string>((resolve) => {
        const abort = () => finish?.("cancelled");
        const timer = setTimeout(() => finish?.("expired"), 120000);
        timer.unref();
        finish = (status, i) => {
          finish = undefined;
          clearTimeout(timer);
          keys.clear();
          signal.removeEventListener("abort", abort);
          if (messageId) close(messageId);
          resolve(
            JSON.stringify({
              status,
              authorization: false,
              ...(i !== undefined && i >= 0
                ? { choice: i + 1, label: labels[i] }
                : {}),
            }),
          );
        };
        signal.addEventListener("abort", abort, { once: true });
        const header = pt
          ? "Pergunta do agente · Não é uma autorização · 2 min"
          : "Agent question · Not an approval · 2 min";
        void show(
          chatId,
          header + "\n\n" + question,
          rows,
          undefined,
          undefined,
          { silent: true },
        ).then(
          (id) => {
            if (!/^[1-9]\d*$/.test(id)) return finish?.("unavailable");
            if (!finish || !live()) {
              close(id);
              finish?.("cancelled");
            } else messageId = id;
          },
          () => finish?.("unavailable"),
        );
      });
    },
  };
}
