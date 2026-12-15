import { eligibleEvidence, localFact, projectNames } from "./extract.js";
import { procedureSpans } from "./procedure.js";
import type { Evidence } from "./queue.js";

export interface Turn extends Evidence {
  failed: boolean;
}

// Neither a hypothetical nor a negated outcome is a report of what happened.
const uncertain =
  /\?|n['’]t\b|\b(?:no|not|never|nothing|none|neither|nobody|without|if|unless|whether|would|could|should|might|may|maybe|perhaps|probably|possibly|doubt\w*|unsure|uncertain|think|hope|wish|wonder|suppose|imagine|assume|assuming|pretend|não|nao|nunca|nada|nenhum|se|talvez|duvido|acho)\b/iu;

// Require every clause to report success. A positive prefix alone can hide
// a later failure, qualification or reversal.
const affirmative =
  /^(?:(?:it|that|this|everything|isso|tudo) |(?:the|our|all|os|as) (?:[\p{L}-]+ ){1,4})?(?:now |finally )?(?:worked|succeeded|passed|checks out|match(?:es)? the [\p{L}-]+|funcionou|deu certo|passou|passaram|validado|conferido|(?:is|are) (?:right|correct)(?: for (?:each|every) \p{L}+)?)$/iu;
const verified =
  /^(?:(?:i )?(?:validated|verified)(?: (?:it|that|this|the [\p{L}-]+)(?: against the [\p{L}-]+)?)?|(?:conferi|validei|verifiquei)(?: (?:os?|as?) [\p{L}-]+)?)$/iu;

export function validation(text: string) {
  return (
    !uncertain.test(text) &&
    !/\b(?:failed|wrong|incorrect|poorly|barely|partially|still|except|but|broke|broken|falhou|errado|incorreto|mas|ainda|quebrou)\b/iu.test(
      text,
    ) &&
    text
      .trim()
      .replace(/^(?:yes|ok|sim)[,!.\s]+/iu, "")
      .replace(/[.!]+$/u, "")
      .split(/(?:[.!]+\s+|\s+(?:and|e)\s+)/iu)
      .every((clause) => affirmative.test(clause) || verified.test(clause))
  );
}

export function failure(turn: Turn) {
  if (turn.failed) return true;
  const report = turn.text.replace(
    /\b(?:didn['’]t work|did not work|n[aã]o funcionou)\b/giu,
    "failed",
  );
  return (
    !uncertain.test(report) &&
    /\b(?:(?:failed|falhou)(?=$|[.!,:;]|\s+(?:to|because|again|on|at|with|porque|ao)\b)|(?:was|were|is|are) (?:wrong|incorrect)|(?:estava|está|ficou) (?:errado|incorreto))\b/iu.test(
      report.trim(),
    )
  );
}

export function correctedStep(turn: Turn) {
  return !failure(turn) && !validation(turn.text) && !localFact(turn.text);
}

export function assemble(turns: Turn[], id: number, selection: unknown) {
  if (
    !selection ||
    typeof selection !== "object" ||
    Object.keys(selection).some(
      (k) => !["failed", "trigger", "steps"].includes(k),
    )
  )
    return;
  const { failed, trigger, steps } = selection as Record<string, unknown>;
  const start = turns.findIndex((t) => t.id === failed);
  const end = turns.at(-1);
  if (
    start < 0 ||
    !end ||
    end.id !== id ||
    end.failed ||
    !validation(end.text) ||
    typeof trigger !== "string" ||
    !Array.isArray(steps) ||
    !steps.length ||
    steps.length > 5
  )
    return;
  const attempt = turns[start];
  if (!failure(attempt)) return;
  const at = attempt.text.indexOf(trigger);
  if (
    at < 0 ||
    !procedureSpans(
      attempt.text,
      [at, at + trigger.length],
      [[0, attempt.text.length]],
    )
  )
    return;
  const corrected = turns.slice(start + 1, -1);
  if (
    corrected.length !== steps.length ||
    corrected.some((t, i) => t.id !== steps[i] || !correctedStep(t))
  )
    return;
  const projects = new Set(
    turns.slice(start).flatMap((t) => projectNames(t.text)),
  );
  if (
    projects.size > 1 ||
    [...projects].some((p) => !projectNames(trigger).includes(p))
  )
    return;

  // Persist only the exact task name and complete corrected owner turns.
  let text = attempt.text.slice(at, at + trigger.length);
  const offsets = corrected.map((t) => {
    const from = text.length + 1;
    text += "\n" + t.text;
    return [from, text.length];
  });
  const spans = procedureSpans(text, [0, trigger.length], offsets);
  if (!spans || !eligibleEvidence(text)) return;
  return { text, spans };
}
