import { validSkillName } from "../skills.js";

export interface Draft {
  name: string;
  description: string;
  triggers: string[];
  body: string;
}

export class DraftError extends Error {}

// This is a local text heuristic, not how an ACP agent chooses skills.
export function words(text: string) {
  return (
    text
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(" ");
}

function validText(
  value: unknown,
  limit: number,
  multiline = false,
): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    return false;
  return !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(
    multiline ? value.replace(/[\n\t]/g, "") : value,
  );
}

export function draftFrom(value: unknown): Draft {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).some(
      (k) => !["name", "description", "triggers", "body"].includes(k),
    )
  )
    throw new DraftError("Use only name, description, triggers and body.");
  const { name, description, triggers, body } = value as Partial<Draft>;
  if (typeof name !== "string" || !validSkillName(name))
    throw new DraftError(
      "Use a lowercase skill name (letters, digits, single hyphens; 1–64 characters).",
    );
  if (!validText(description, 400))
    throw new DraftError("Write a one-line description (1–400 characters).");
  if (!validText(body, 6000, true))
    throw new DraftError(
      "Write the steps in body (1–6000 characters). No unsafe controls.",
    );
  if (
    !Array.isArray(triggers) ||
    !triggers.length ||
    triggers.length > 20 ||
    !triggers.every((t) => validText(t, 500) && words(t)) ||
    triggers.join("").length > 500
  )
    throw new DraftError(
      "Use 1–20 single-line trigger phrases (500 characters total).",
    );
  return { name, description, triggers, body };
}

function examples(text: string) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (
    !lines.length ||
    lines.length > 100 ||
    !lines.every((line) => validText(line, 512))
  )
    throw new DraftError(
      "Provide 1–100 examples, one per line, up to 512 characters each.",
    );
  return lines;
}

export function suggest(text: string): Draft {
  const samples = [...new Set(examples(text).map(words))];
  // Count a phrase at most once per distinct example. Never infer steps.
  for (let size = 5; size >= 2; size--) {
    const seen = new Set<string>();
    for (const sample of samples) {
      const tokens = sample.split(" ");
      const current = new Set<string>();
      for (let i = size; i <= tokens.length; i++) {
        const phrase = tokens.slice(i - size, i).join(" ");
        if (phrase.length <= 64) current.add(phrase);
      }
      for (const phrase of current) {
        if (seen.has(phrase))
          return {
            name: phrase.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
            description: `Use when asked to ${phrase}.`,
            triggers: [phrase],
            body: "",
          };
        seen.add(phrase);
      }
    }
  }
  throw new DraftError("No phrase of 2–5 words shared by distinct examples.");
}

export function testTriggers(text: string, target: string, drafts: Draft[]) {
  const index = drafts.map(({ name, triggers }) => ({
    name,
    phrases: triggers.map((t) => ` ${words(t)} `),
  }));
  return examples(text).map((line, number) => {
    const request = words(line);
    if (!/^[+-] +/.test(line) || !request)
      throw new DraftError(
        "Start each test with + or - and a space, then an example request.",
      );
    const sample = ` ${request} `;
    const matches = index
      .filter((d) => d.phrases.some((phrase) => sample.includes(phrase)))
      .map((d) => d.name);
    return {
      test: number + 1,
      pass: matches.includes(target) === line.startsWith("+"),
      matches,
    };
  });
}

export function duplicates(candidate: Draft, drafts: Draft[]) {
  const triggers = new Set(candidate.triggers.map(words));
  const description = words(candidate.description),
    body = words(candidate.body);
  return drafts.flatMap((d) => {
    if (d.name === candidate.name) return [];
    const reasons: string[] = [];
    if (description && words(d.description) === description)
      reasons.push("same description");
    if (body && words(d.body) === body) reasons.push("same steps");
    if (d.triggers.some((t) => triggers.has(words(t))))
      reasons.push("shared trigger");
    return reasons.length ? [{ name: d.name, reasons }] : [];
  });
}

export function draftDiff(before: Draft, after: Draft) {
  const changes: string[] = [];
  // One changed span per field; avoid quadratic line alignment for long bodies.
  for (const field of ["description", "triggers", "body"] as const) {
    const lines = (value: string | string[]) =>
      typeof value === "string" ? value.split("\n") : value;
    const a = lines(before[field]),
      b = lines(after[field]);
    let start = 0,
      endA = a.length,
      endB = b.length;
    while (start < endA && a[start] === b[start]) start++;
    if (start === endA && start === endB) continue;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }
    changes.push(
      `${field} line ${start + 1}`,
      ...a.slice(start, endA).map((s) => `- ${s}`),
      ...b.slice(start, endB).map((s) => `+ ${s}`),
    );
  }
  return changes.join("\n");
}

export function reviewText(d: Draft) {
  return `---\nname: ${JSON.stringify(d.name)}\ndescription: ${JSON.stringify(d.description)}\ndisable-model-invocation: true\n---\n\n${d.body}\n`;
}
