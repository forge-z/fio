/**
 * Agent Markdown to Telegram text plus `MessageEntity` spans. The rules are
 * adapted from pi-bot src/telegram-format.ts (MIT, Copyright 2026 ForgeZ):
 * only http(s) links without credentials, plain link labels, no formatting
 * inside code and no empty entities. Entities replace `parse_mode`, so agent
 * text cannot inject markup and every split part stays valid on its own.
 * Anything that is not well-formed stays literal.
 */

export interface Entity {
  type: "bold" | "italic" | "code" | "pre" | "text_link" | "blockquote";
  /** UTF-16 code units, as Telegram counts them. */
  offset: number;
  length: number;
  url?: string;
  language?: string;
}

export interface Formatted {
  text: string;
  entities: Entity[];
}

type Style = "bold" | "italic";

interface Run {
  quoted?: boolean;
  text: string;
  styles: readonly Style[];
  code?: "inline" | "block";
  language?: string;
  url?: string;
}

const PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const WORD = /[\p{L}\p{N}]/u;
/** Emphasis nested deeper than this stays literal. */
const MAX_DEPTH = 16;

/**
 * Unclosed markers rescan the rest of their line, which is quadratic on
 * hostile text. Each line gets work linear in its length; a line that runs
 * out stays literal, so formatting never stalls the caller.
 */
class TooComplex extends Error {}
let budget = 0;
function spend(units: number) {
  budget -= units;
  if (budget < 0) throw new TooComplex();
}

export function formatMarkdown(source: string): Formatted {
  return build(markdownRuns(source));
}

/** Shared syntax parser, before channel-specific escaping and layout. */
export function markdownRuns(source: string, whatsApp = false) {
  return parseLines(source.split(/\r?\n/), false, whatsApp);
}

// Require whitespace or EOL: comparisons like a > b, >= and >5 stay text.
const QUOTE = /^ {0,3}>(?:[ \t]|$)/;

function parseLines(
  lines: string[],
  quoted: boolean,
  whatsApp: boolean,
): Run[] {
  const runs: Run[] = [];
  const newline = (index: number) => {
    if (index < lines.length - 1) runs.push({ text: "\n", styles: [] });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!quoted && QUOTE.test(line)) {
      const block: string[] = [];
      do {
        block.push(lines[i]!.replace(QUOTE, ""));
        i++;
      } while (i < lines.length && QUOTE.test(lines[i]!));
      // Parse fences and inline markup normally, but never nest quotes.
      for (const run of parseLines(block, true, whatsApp))
        runs.push({ ...run, quoted: true });
      newline(--i);
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      const marker = fence[1]!;
      let end = i + 1;
      while (end < lines.length && !closesFence(lines[end]!, marker)) end++;
      const code = lines.slice(i + 1, end).join("\n");
      const language = /^\s*([\w+#.-]{1,32})\s*$/.exec(fence[2]!)?.[1];
      if (code.trim())
        runs.push({
          text: code,
          styles: [],
          code: "block",
          ...(language && { language }),
        });
      else if (code) runs.push({ text: code, styles: [] });
      i = end;
      newline(i);
      continue;
    }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    const parsed: Run[] = [];
    budget = 64 * line.length + 4096;
    try {
      inline(
        heading ? heading[1]! : line,
        heading ? ["bold"] : [],
        parsed,
        0,
        whatsApp,
      );
      for (const run of parsed) runs.push(run);
    } catch (error) {
      if (!(error instanceof TooComplex)) throw error;
      runs.push({ text: line, styles: [] });
    }
    newline(i);
  }
  return runs;
}

/**
 * Parts of at most `limit` UTF-16 units whose texts join back to the input.
 * Each cut prefers, in the second half of a part: the start of an entity
 * that would straddle it but fits in one part, a paragraph break, a line
 * break, a space. A surrogate pair is never cut. An entity that still
 * straddles a cut continues in the next part with the same type.
 */
export function splitFormatted(
  { text, entities }: Formatted,
  limit: number,
): Formatted[] {
  const parts: Formatted[] = [];
  for (let start = 0; start < text.length;) {
    const end = cut(text, entities, start, limit);
    const piece = text.slice(start, end);
    // Telegram drops edge whitespace; an entity must not cover it.
    const visible = start + piece.trimEnd().length;
    if (piece.trim())
      parts.push({
        text: piece,
        entities: entities.flatMap((entity) => {
          const from = Math.max(entity.offset, start);
          const to = Math.min(entity.offset + entity.length, visible);
          return to > from && text.slice(from, to).trim()
            ? [{ ...entity, offset: from - start, length: to - from }]
            : [];
        }),
      });
    start = end;
  }
  return parts;
}

function cut(text: string, entities: Entity[], start: number, limit: number) {
  const end = start + limit;
  if (end >= text.length) return text.length;
  const half = start + limit / 2;
  const whole = entities.find(
    (entity) =>
      entity.offset >= half &&
      entity.offset < end &&
      entity.offset + entity.length > end &&
      entity.length <= limit,
  );
  if (whole) return whole.offset;
  const window = text.slice(start, end);
  for (const separator of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(separator);
    if (at >= limit / 2) return start + at + separator.length;
  }
  return /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end;
}

function closesFence(line: string, marker: string) {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return (
    !!match && match[1]![0] === marker[0] && match[1]!.length >= marker.length
  );
}

/** The backtick run starting at `at`. */
function ticks(source: string, at: number) {
  let end = at;
  while (source[end] === "`") end++;
  spend(end - at);
  return source.slice(at, end);
}

function inline(
  source: string,
  styles: readonly Style[],
  runs: Run[],
  depth: number,
  whatsApp = false,
) {
  const url = /https?:\/\/(?=[^\s`<>])/iy;
  let plain = "";
  const flush = () => {
    if (plain) runs.push({ text: plain, styles });
    plain = "";
  };
  let i = 0;
  while (i < source.length) {
    spend(1);
    if (whatsApp && (i === 0 || /[\s(<]/.test(source[i - 1]!))) {
      url.lastIndex = i;
      if (url.test(source)) {
        let end = url.lastIndex,
          parens = 0;
        while (end < source.length && !/[\s`<>]/.test(source[end]!)) {
          if (source[end] === "(") parens++;
          if (source[end] === ")" && !parens--) break;
          end++;
        }
        const bare = source.slice(i, end);
        flush();
        runs.push({ text: bare, url: bare, styles });
        i += bare.length;
        continue;
      }
    }
    const char = source[i]!;
    if (char === "\\" && PUNCTUATION.test(source[i + 1] ?? "")) {
      // Escaped ticks may flank a separate emphasis run. Guard them here,
      // while the source still distinguishes them from code delimiters.
      plain += whatsApp && source[i + 1] === "`" ? "`\u200b" : source[i + 1];
      i += 2;
      continue;
    }
    if (char === "`") {
      const fence = ticks(source, i);
      const start = i + fence.length;
      const end = codeEnd(source, start, fence);
      let code = end > start ? source.slice(start, end) : "";
      if (code.trim()) {
        if (code.startsWith(" ") && code.endsWith(" "))
          code = code.slice(1, -1);
        flush();
        runs.push({ text: code, styles: [], code: "inline" });
        i = end + fence.length;
        continue;
      }
      plain += fence;
      i = start;
      continue;
    }
    if (char === "[") {
      const link = parseLink(source, i, depth);
      if (link) {
        flush();
        runs.push({ text: link.label, styles, url: link.url });
        i = link.end;
        continue;
      }
    }
    if (char === "*" || char === "_") {
      const mark = source[i + 1] === char ? char + char : char;
      const end = depth < MAX_DEPTH ? emphasisEnd(source, i, mark) : undefined;
      if (end !== undefined) {
        flush();
        spend(end - i);
        inline(
          source.slice(i + mark.length, end),
          [...styles, mark.length === 2 ? "bold" : "italic"],
          runs,
          depth + 1,
          whatsApp,
        );
        i = end + mark.length;
        continue;
      }
      plain += mark;
      i += mark.length;
      continue;
    }
    plain += char;
    i++;
  }
  flush();
}

/** Closing backtick run of exactly the opening length, or -1. */
function codeEnd(source: string, from: number, fence: string) {
  for (
    let last = from, at = source.indexOf(fence, from);
    at >= 0;
    last = at, at = source.indexOf(fence, at + 1)
  ) {
    spend(at - last + 1);
    if (
      (at === from || source[at - 1] !== "`") &&
      source[at + fence.length] !== "`"
    )
      return at;
  }
  spend(source.length - from);
  return -1;
}

function emphasisEnd(source: string, start: number, mark: string) {
  const char = mark[0]!;
  const open = start + mark.length;
  if (!source[open] || /\s/.test(source[open]!)) return;
  if (char === "_" && WORD.test(source[start - 1] ?? "")) return;
  for (let at = open + 1; at < source.length; at++) {
    spend(1);
    const current = source[at]!;
    if (current === "\\") {
      at++;
      continue;
    }
    if (current === "`") {
      const fence = ticks(source, at);
      const end = codeEnd(source, at + fence.length, fence);
      at = (end > 0 ? end : at) + fence.length - 1;
      continue;
    }
    if (current !== char) continue;
    let run = 1;
    while (source[at + run] === char) run++;
    spend(run);
    const close =
      run === mark.length ? at : run >= 3 ? at + run - mark.length : -1;
    if (
      close > open &&
      !/\s/.test(source[close - 1]!) &&
      !(char === "_" && WORD.test(source[close + mark.length] ?? ""))
    )
      return close;
    at += run - 1;
  }
}

function parseLink(source: string, start: number, nesting: number) {
  const close = source.indexOf("](", start + 1);
  spend((close < 0 ? source.length : close) - start);
  if (close < 0) return;
  const raw = source.slice(start + 1, close);
  if (raw.includes("[") || raw.includes("]")) return;
  let depth = 0;
  let at = close + 2;
  for (; at < source.length; at++) {
    spend(1);
    const char = source[at]!;
    if (/\s/.test(char)) return;
    if (char === "(") depth++;
    else if (char === ")") {
      if (!depth) break;
      depth--;
    }
  }
  if (at >= source.length) return;
  const url = safeUrl(source.slice(close + 2, at));
  const parts: Run[] = [];
  inline(raw, [], parts, nesting + 1);
  // Telegram forbids code inside links; keep labels plain.
  const label = parts.map((part) => part.text).join("");
  if (!url || !label.trim()) return;
  return { label, url, end: at + 1 };
}

function safeUrl(value: string) {
  if (!value || /[\u0000- \u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return;
    if (url.username || url.password) return;
    return url.href;
  } catch {
    return;
  }
}

function build(runs: Run[]): Formatted {
  let text = "";
  const entities: Entity[] = [];
  let quote: Entity | undefined;
  const open = new Map<Style, Entity>();
  for (const run of runs) {
    if (!run.text) continue;
    const offset = text.length;
    const length = run.text.length;
    text += run.text;
    if (!run.quoted) quote = undefined;
    else if (quote) quote.length = text.length - quote.offset;
    else {
      quote = { type: "blockquote", offset, length };
      entities.push(quote);
    }
    for (const style of ["bold", "italic"] as const) {
      const current = open.get(style);
      if (run.code || !run.styles.includes(style)) open.delete(style);
      else if (current) current.length = text.length - current.offset;
      else {
        const entity: Entity = { type: style, offset, length };
        entities.push(entity);
        open.set(style, entity);
      }
    }
    if (run.code === "inline") entities.push({ type: "code", offset, length });
    if (run.code === "block")
      entities.push({
        type: "pre",
        offset,
        length,
        ...(run.language && { language: run.language }),
      });
    if (run.url)
      entities.push({ type: "text_link", offset, length, url: run.url });
  }
  entities.sort((a, b) => a.offset - b.offset);
  return {
    text,
    entities: entities.filter((entity) =>
      text.slice(entity.offset, entity.offset + entity.length).trim(),
    ),
  };
}
