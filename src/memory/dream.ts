import { parseArgs } from "node:util";
import { configPath, loadConfig } from "../config.js";
import { MEMORY_FILE, MEMORY_LIMIT, MemoryFiles } from "./files.js";

const USAGE =
  "Usage: fio dream --bot <name> [--config fio.yaml]\nReview shared MEMORY.md once for possible conflicts and duplicates. Read only; no model.";
const PAIR_LIMIT = 20;
const NOTE_LIMIT = 100;

// Mirror only explicit contrasts. Preserve word order and require the rest
// of the subject to match; this is a review hint, never a merge decision.
const states = new Map([
  ["enabled", "disabled"],
  ["required", "optional"],
  ["public", "private"],
  ["ativado", "desativado"],
  ["ativada", "desativada"],
  ["obrigatorio", "opcional"],
  ["obrigatoria", "opcional"],
  ["publico", "privado"],
  ["publica", "privada"],
]);
const opposites = new Set(states.values());
const units =
  /^(?:seconds?|segundos?|minutes?|minutos?|hours?|horas?|days?|dias?|weeks?|semanas?|months?|mes|meses)$/;

function note(line: number, text: string) {
  const exact = text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
  const label = /^([^:=]{3,48})\s*[:=]\s*\S/.exec(exact)?.[1].trim();
  const words =
    exact
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .match(/[+-]?\d+(?:[.,]\d+)*%?|\p{L}+/gu) ?? [];
  const values: string[] = [];
  const topic: string[] = [];
  let subjects = 0;
  for (const [i, word] of words.entries()) {
    if (/^(?:not|never|nao|nunca)$/.test(word)) {
      values.push(word);
    } else if (/\d/.test(word)) {
      values.push(word);
      topic.push("#");
    } else if (units.test(word) && /\d/.test(words[i - 1] ?? "")) {
      values.push(word);
      topic.push("@time");
    } else if (states.has(word) || opposites.has(word)) {
      values.push(word);
      topic.push("@" + (states.get(word) ?? word));
    } else {
      topic.push(word);
      if (word.length >= 3) subjects++;
    }
  }
  return {
    line,
    exact,
    label,
    subject: subjects ? topic.join(" ") : undefined,
    values: values.join(" "),
  };
}

function report(content: string) {
  if (Buffer.byteLength(content) > MEMORY_LIMIT)
    throw new Error("MEMORY.md exceeds the shared memory limit.");
  const notes = content.split(/\r?\n/).flatMap((text, i) => {
    const item = /^\s*[-*+]\s+(.+)$/.exec(text)?.[1].trim();
    return item ? [note(i + 1, item)] : [];
  });
  if (notes.length > NOTE_LIMIT)
    throw new Error(`Dream supports up to ${NOTE_LIMIT} list items.`);
  const conflicts: string[] = [];
  const duplicates: string[] = [];
  for (const [i, a] of notes.entries()) {
    for (const b of notes.slice(i + 1)) {
      const pair = `lines ${a.line} and ${b.line}`;
      if (a.exact === b.exact) duplicates.push(`Duplicate: ${pair}`);
      else if (
        (a.label && a.label === b.label) ||
        (a.subject && a.subject === b.subject && a.values !== b.values)
      )
        conflicts.push(`Possible conflict: ${pair}`);
    }
  }
  return [
    `Dream · shared MEMORY.md · items: ${notes.length}, possible conflicts: ${conflicts.length}, duplicates: ${duplicates.length}.`,
    ...[...conflicts, ...duplicates].slice(0, PAIR_LIMIT),
    `Review hints only (first ${PAIR_LIMIT} pairs). No changes made.`,
  ].join("\n");
}

/** Operator-only and opt-in. Never open the relay store or scan private history. */
export function dream(args: string[]) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]))
    return console.log(USAGE);
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: { bot: { type: "string" }, config: { type: "string" } },
  });
  if (!values.bot || tokens.length !== Object.keys(values).length)
    throw new Error(USAGE);
  const file = configPath(
    values.config === undefined ? [] : ["--config", values.config],
    process.env,
    process.cwd(),
  );
  const bot = loadConfig(file).bots.find((item) => item.name === values.bot);
  if (!bot) throw new Error("--bot must name a bot in the config");
  let content = "";
  try {
    content = new MemoryFiles(bot.memoryDir).read(MEMORY_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Cannot safely read MEMORY.md.");
  }
  console.log(report(content));
}
