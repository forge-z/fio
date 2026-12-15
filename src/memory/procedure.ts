// Learned owner procedures: the model only points at spans of the owner's own
// words; Fio validates them structurally and keeps the original text as the
// single stored copy. Nothing here inspects the subject of the evidence.
import { isStopWord } from "./extract.js";

/** Per owner, inside the existing notes quota. */
export const MAX_PROCEDURES = 16;
export const PROCEDURE_BYTES = 8 * 1024;
/** Serialized {trigger,steps} after validation. */
export const BODY_BYTES = 640;
const MAX_STEPS = 5;

export type Span = [number, number];
export interface ProcedureSpans {
  trigger: Span;
  steps: Span[];
}
export interface ProcedureMeta extends ProcedureSpans {
  /** Completed turns that received this body, and the last one's time. */
  uses?: number;
  used?: number;
}

const words = new Intl.Segmenter("en", { granularity: "word" });
// Sentence terminators in common scripts, plus a line break.
const STOPS = new Set([".", "!", "?", ";", "\n", "。", "！", "？", "；", "…"]);
const BLANK = new Set([" ", "\t", "\r", " ", "　"]);

function fold(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function wordBoundaries(text: string) {
  const edges = new Set<number>([0, text.length]);
  for (const { index, segment } of words.segment(text)) {
    edges.add(index);
    edges.add(index + segment.length);
  }
  return edges;
}

/** Word-like segments in any script, without the shared stop words. */
export function lookupTerms(text: string) {
  const terms = new Set<string>();
  for (const { segment, isWordLike } of words.segment(fold(text))) {
    if (!isWordLike || isStopWord(segment)) continue;
    // A single Latin letter carries no subject; a CJK character can.
    if (segment.length === 1 && segment.charCodeAt(0) < 0x80) continue;
    terms.add(segment);
  }
  return [...terms];
}

export function wordCount(text: string) {
  let count = 0;
  for (const { isWordLike } of words.segment(text)) if (isWordLike) count++;
  return count;
}

function isSpan(value: unknown, length: number): value is Span {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [start, end] = value;
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start < end &&
    end <= length
  );
}

// Never split a UTF-16 surrogate pair.
function codePointEdge(text: string, at: number) {
  if (at <= 0 || at >= text.length) return true;
  const low = text.charCodeAt(at);
  const high = text.charCodeAt(at - 1);
  return !(low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff);
}

function trimmed(text: string, [start, end]: Span) {
  const part = text.slice(start, end);
  return part.length > 0 && part === part.trim();
}

/** A step starts a sentence or line: only blanks after a terminator. */
function sentenceStart(text: string, at: number) {
  for (let i = at - 1; i >= 0; i--) {
    if (STOPS.has(text[i])) return true;
    if (!BLANK.has(text[i])) return false;
  }
  return true;
}

/** A step ends its sentence or line, so no trailing condition is dropped. */
function sentenceEnd(text: string, at: number) {
  if (STOPS.has(text[at - 1])) return true;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "\n") return true;
    if (!BLANK.has(text[i])) return false;
  }
  return true;
}

/** Undefined unless every offset is valid against this exact evidence. */
export function procedureSpans(
  text: string,
  trigger: unknown,
  steps: unknown,
): ProcedureSpans | undefined {
  const edges = wordBoundaries(text);
  const valid = (span: Span) =>
    codePointEdge(text, span[0]) &&
    codePointEdge(text, span[1]) &&
    edges.has(span[0]) &&
    edges.has(span[1]) &&
    trimmed(text, span);
  if (!isSpan(trigger, text.length) || !valid(trigger)) return;
  const name = Buffer.byteLength(text.slice(...trigger));
  if (name < 3 || name > 64 || !lookupTerms(text.slice(...trigger)).length)
    return;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS)
    return;
  let last = 0;
  for (const step of steps) {
    if (
      !isSpan(step, text.length) ||
      step[0] < last ||
      !valid(step) ||
      !sentenceStart(text, step[0]) ||
      !sentenceEnd(text, step[1]) ||
      !wordCount(text.slice(...step))
    )
      return;
    last = step[1];
  }
  const spans: ProcedureSpans = {
    trigger: [trigger[0], trigger[1]],
    steps: (steps as Span[]).map(([start, end]) => [start, end]),
  };
  if (
    Buffer.byteLength(JSON.stringify(procedureBody(text, spans))) > BODY_BYTES
  )
    return;
  return spans;
}

export function procedureBody(text: string, spans: ProcedureSpans) {
  return {
    trigger: text.slice(...spans.trigger),
    steps: spans.steps.map((step) => text.slice(...step)),
  };
}

/** Parse stored metadata defensively and recheck it against the text. */
export function storedProcedure(text: string, meta: string | null) {
  try {
    const parsed = JSON.parse(meta ?? "") as ProcedureMeta;
    const spans = procedureSpans(text, parsed.trigger, parsed.steps);
    if (!spans) return;
    return {
      ...spans,
      uses: Number.isSafeInteger(parsed.uses) ? parsed.uses! : 0,
      used: Number.isSafeInteger(parsed.used) ? parsed.used! : 0,
    };
  } catch {
    return;
  }
}
