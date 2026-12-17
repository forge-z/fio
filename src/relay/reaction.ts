import { isEmoji } from "../channels/reactions.js";

export const REACTION_INSTRUCTION =
  "To acknowledge the latest user message with a native reaction, start your final answer with a line like [fio:react 👍] (one supported emoji, e.g. 👍 or ❤️). For a reaction without a text reply, output only that line. To also send text, put it on the following lines. For a text-only reply, omit the line.";

export function parseReactionReply(text: string): {
  text: string;
  emoji?: string;
} {
  const output = text.trimStart();
  const match = /^\[fio:react (\S+)\][ \t]*(?:\r?\n|$)/u.exec(output);
  const emoji = match?.[1];
  if (!match || !emoji || !isEmoji(emoji)) return { text };
  return { emoji, text: output.slice(match[0].length) };
}
