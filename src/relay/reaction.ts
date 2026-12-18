import { isEmoji } from "../channels/reactions.js";

export const REACTION_INSTRUCTION =
  'Use the react tool from fio-reactions to send one native emoji reaction to the latest user message. For a short acknowledgement such as "ok", "sim", or "entendi", react and end the turn without writing any text. If you need to both react and reply, call react before writing any reply text.';

export function isShortAcknowledgement(text: string) {
  const reply = text.trim();
  return (
    isEmoji(reply) ||
    /^(?:ok|sim|entendi|beleza)$/iu.test(
      reply.replace(/^\p{P}+|\p{P}+$/gu, "").trim(),
    )
  );
}

const legacy = String.raw`\[\s*f\s*i\s*o\s*:\s*r\s*e\s*a\s*c\s*t\b[^\]\r\n]*(?:\]|(?=\r?$))`;
const correction = String.raw`[ \t]*\((?:fix(?:ing)?\s+(?:a\s+|the\s+)?typo|correct(?:ed|ion)?)[^()\r\n]*${legacy}[ \t]*\)`;
const directives = new RegExp(
  String.raw`(?:${correction}|\x60?${legacy}\x60?)`,
  "gimu",
);

export function stripReactionDirectives(text: string) {
  return text.replace(directives, "");
}
