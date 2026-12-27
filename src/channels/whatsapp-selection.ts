import { randomInt, timingSafeEqual } from "node:crypto";
import type { Choices, selector } from "../agents/options.js";
import type {
  HarnessPickerOption,
  HarnessPickerState,
} from "../harness-switch.js";

/**
 * Textual selection and explicit expiring nonnumeric confirmation helpers
 * for official WhatsApp `/model`, `/thinking`, and `/harness`.
 *
 * Never uses bare numbers for selection or confirmation so replies cannot be
 * confused with numbered tool-approval prompts.
 */

export const WHATSAPP_HARNESS_CONFIRM_TTL_MS = 60_000;

const CONFIRM_ALPHABET = "abcdefghjkmnpqrstuvwxyz";
const CONFIRM_CODE_LENGTH = 8;
const NONNUMERIC_CODE = /^[a-z]{8}$/;

export interface WhatsAppHarnessConfirm {
  owner: string;
  chatId: string;
  sourceMessageId: string;
  currentKey: string;
  target: Pick<HarnessPickerOption, "key" | "selector" | "target" | "label">;
  code: string;
  expiresAt: number;
}

export type WhatsAppHarnessControl =
  { kind: "confirm"; arg: string } | { kind: "cancel" };

export type WhatsAppHarnessSubcommand =
  | { kind: "list" }
  | { kind: "current" }
  | { kind: "recovery" }
  | { kind: "use"; target: string }
  | { kind: "confirm"; arg: string }
  | { kind: "cancel" }
  | { kind: "usage" };

export type WhatsAppHarnessMatch =
  { ok: true; option: HarnessPickerOption } | { ok: false; message: string };

/** Local textual listing for `/model` and `/thinking` (never numeric). */
export function formatWhatsAppSelection(
  field: keyof Choices,
  option: NonNullable<ReturnType<typeof selector>>,
  lead?: string,
): string {
  const command = field === "model" ? "model" : "thinking";
  const lines: string[] = [];
  if (lead?.trim()) lines.push(lead.trim());
  lines.push(`Current ${field}: ${option.current}`);
  for (const { name, value } of option.items) {
    const detail = name && name !== value ? ` — ${name}` : "";
    const current = value === option.current ? " (current)" : "";
    lines.push(`• /${command} ${value}${detail}${current}`);
  }
  if (field === "model") lines.push("Reset: /model reset");
  return lines.join("\n");
}

/** Resolves a textual `/model` or `/thinking` argument without numeric indices. */
export function resolveWhatsAppOptionValue(
  option: NonNullable<ReturnType<typeof selector>>,
  raw: string,
): string | undefined {
  const query = raw.trim();
  if (!query) return undefined;
  if (option.values.includes(query)) return query;
  const lower = query.toLowerCase();
  const byValue = option.items.filter(
    (item) => item.value.toLowerCase() === lower,
  );
  if (byValue.length === 1) return byValue[0]!.value;
  if (byValue.length > 1) return undefined;
  const byName = option.items.filter(
    (item) => item.name.toLowerCase() === lower,
  );
  return byName.length === 1 ? byName[0]!.value : undefined;
}

/** Recognizes `/harness confirm ...` and `/harness cancel` before invalidation. */
export function parseWhatsAppHarnessControl(
  text: string,
): WhatsAppHarnessControl | undefined {
  const match = /^\/harness(?:@[\w.]+)?(?:\s+(.*))?$/is.exec(text.trim());
  if (!match) return undefined;
  const args = match[1]?.trim() ?? "";
  if (/^cancel$/i.test(args)) return { kind: "cancel" };
  const confirm = /^confirm(?:\s+(.*))?$/is.exec(args);
  if (confirm) return { kind: "confirm", arg: confirm[1]?.trim() ?? "" };
  return undefined;
}

export function parseWhatsAppHarnessSubcommand(
  args: string,
): WhatsAppHarnessSubcommand {
  const trimmed = args.trim();
  if (!trimmed || /^list$/i.test(trimmed)) return { kind: "list" };
  if (/^current$/i.test(trimmed)) return { kind: "current" };
  if (/^recovery$/i.test(trimmed)) return { kind: "recovery" };
  if (/^cancel$/i.test(trimmed)) return { kind: "cancel" };
  const confirm = /^confirm(?:\s+(.*))?$/is.exec(trimmed);
  if (confirm) return { kind: "confirm", arg: confirm[1]?.trim() ?? "" };
  const use = /^use\s+(.+)$/is.exec(trimmed);
  if (use) return { kind: "use", target: use[1]!.trim() };
  return { kind: "usage" };
}

/** Local textual listing for `/harness` reusing Telegram's literal labels. */
export function formatWhatsAppHarnessList(state: HarnessPickerState): string {
  const lines = [`Harness for ${state.bot}:`];
  const sorted = [...state.options].sort((a, b) =>
    a.label.localeCompare(b.label, "en", { sensitivity: "base" }),
  );
  if (!sorted.some((o) => o.current))
    lines.push("• custom ACP agent (current, not managed)");
  for (const choice of sorted)
    lines.push(`• ${choice.label}${choice.current ? " (current)" : ""}`);
  if (!sorted.length)
    lines.push("No harness accounts configured. Use fio setup.");
  lines.push("Switch: /harness use <harness>");
  lines.push("Current: /harness current");
  return lines.join("\n");
}

function normalizeQuery(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Matches a `/harness use <name>` argument against live picker options only. */
export function resolveWhatsAppHarnessChoice(
  state: HarnessPickerState,
  raw: string,
): WhatsAppHarnessMatch {
  const query = normalizeQuery(raw);
  if (!query)
    return {
      ok: false,
      message:
        "Usage: /harness [list | current | recovery | use <name> | cancel]",
    };
  const byLabel = state.options.filter(
    (o) => normalizeQuery(o.label) === query,
  );
  if (byLabel.length === 1) return { ok: true, option: byLabel[0]! };
  if (byLabel.length > 1)
    return {
      ok: false,
      message: `Ambiguous harness. Choose one: ${byLabel.map((o) => o.label).join(", ")}.`,
    };
  const bySelector = state.options.filter(
    (o) => normalizeQuery(o.selector) === query,
  );
  if (bySelector.length === 1) return { ok: true, option: bySelector[0]! };
  const byTarget = state.options.filter(
    (o) => normalizeQuery(o.target) === query,
  );
  if (byTarget.length === 1) return { ok: true, option: byTarget[0]! };
  const byPrefix = state.options.filter(
    (o) => !o.legacy && normalizeQuery(o.selector).startsWith(query + " "),
  );
  if (byPrefix.length > 1)
    return {
      ok: false,
      message: `Multiple harnesses match. Choose one: ${byPrefix.map((o) => o.label).join(", ")}.`,
    };
  return {
    ok: false,
    message: "Unknown harness. Use /harness to list available harnesses.",
  };
}

/** Generates a random strictly-alphabetic confirmation code (never numeric). */
export function createConfirmationCode(): string {
  let code = "";
  for (let i = 0; i < CONFIRM_CODE_LENGTH; i++) {
    code += CONFIRM_ALPHABET.charAt(randomInt(CONFIRM_ALPHABET.length));
  }
  return code;
}

export function matchesConfirmationCode(
  expected: string,
  provided: string,
): boolean {
  const normalized = provided.trim().toLowerCase();
  if (!NONNUMERIC_CODE.test(normalized) || !NONNUMERIC_CODE.test(expected))
    return false;
  return timingSafeEqual(
    Buffer.from(expected, "ascii"),
    Buffer.from(normalized, "ascii"),
  );
}

export function formatWhatsAppHarnessConfirmPrompt(
  bot: string,
  targetLabel: string,
  code: string,
  ttlMs = WHATSAPP_HARNESS_CONFIRM_TTL_MS,
): string {
  const seconds = Math.max(1, Math.round(ttlMs / 1000));
  return [
    `Harness · ${bot}`,
    `Switch to ${targetLabel}?`,
    `Confirm within ${seconds}s with: /harness confirm ${code}`,
    "Cancel with: /harness cancel",
  ].join("\n");
}

export function matchesPendingTarget(
  state: HarnessPickerState,
  pending: WhatsAppHarnessConfirm,
): HarnessPickerOption | undefined {
  if (state.currentKey !== pending.currentKey) return undefined;
  const matched = state.options.find(
    (o) =>
      o.key === pending.target.key &&
      o.selector === pending.target.selector &&
      o.target === pending.target.target &&
      o.label === pending.target.label,
  );
  return matched && !matched.current ? matched : undefined;
}
