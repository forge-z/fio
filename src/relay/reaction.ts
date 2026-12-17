export const REACTION_INSTRUCTION =
  "Use the react tool from fio-reactions to send one native emoji reaction to the latest user message. If the reaction alone answers the user, end the turn without writing any text. For a reaction and a reply, call the tool and then write the reply.";

const legacy = String.raw`\[\s*f\s*i\s*o\s*:\s*r\s*e\s*a\s*c\s*t\b[^\]\r\n]*(?:\]|(?=\r?$))`;
const correction = String.raw`[ \t]*\((?:fix(?:ing)?\s+(?:a\s+|the\s+)?typo|correct(?:ed|ion)?)[^()\r\n]*${legacy}[ \t]*\)`;
const directives = new RegExp(
  String.raw`(?:${correction}|\x60?${legacy}\x60?)`,
  "gimu",
);

export function stripReactionDirectives(text: string) {
  return text.replace(directives, "");
}
