import { randomBytes } from "node:crypto";
import type { selector, Choices } from "../agents/options.js";
import type {
  HarnessPickerOption,
  HarnessPickerState,
} from "../harness-switch.js";
import type { InlineKeyboard } from "./channel.js";

const PAGE_SIZE = 8;
type Action = { value: string } | { page: number } | "cancel";

export type HarnessMenuAction =
  | {
      kind: "pick";
      key: string;
      selector: string;
      target: string;
      label: string;
    }
  | {
      kind: "confirm";
      consent?: symbol;
      key: string;
      selector: string;
      target: string;
      label: string;
    }
  | { kind: "back" }
  | { kind: "close" };

export function buttonFactory<T>(prefix = "") {
  const actions = new Map<string, T>();
  const button = (text: string, action: T) => {
    const token = `${prefix}${randomBytes(16).toString("hex")}`;
    actions.set(token, action);
    return { text, callback_data: token };
  };
  return { actions, button };
}

export function selectionMenu(
  field: keyof Choices,
  option: NonNullable<ReturnType<typeof selector>>,
  page = 0,
) {
  const { actions, button } = buttonFactory<Action>();
  const pages = Math.ceil(option.items.length / PAGE_SIZE);
  const rows: InlineKeyboard = [];
  for (const { name, value } of option.items.slice(
    page * PAGE_SIZE,
    (page + 1) * PAGE_SIZE,
  )) {
    const label = name && name !== value ? `${name} · ${value}` : value;
    rows.push([
      button(`${value === option.current ? "✓ " : ""}${label}`, { value }),
    ]);
  }
  const nav = [];
  if (page > 0) nav.push(button("← Previous", { page: page - 1 }));
  if (page + 1 < pages) nav.push(button("Next →", { page: page + 1 }));
  if (nav.length) rows.push(nav);
  rows.push([button("Cancel", "cancel")]);
  const count = pages > 1 ? ` · ${page + 1}/${pages}` : "";
  const text = `Current ${field}: ${option.current}\nChoose ${field}${count}`;
  return { text, rows, actions };
}

export function harnessPickerMenu(state: HarnessPickerState) {
  const { actions, button } = buttonFactory<HarnessMenuAction>("harness:");
  const rows: InlineKeyboard = [...state.options]
    .sort((a, b) =>
      a.label.localeCompare(b.label, "en", { sensitivity: "base" }),
    )
    .map((opt) => [
      button(`${opt.current ? "✓ " : ""}${opt.label}`, {
        kind: "pick",
        key: opt.key,
        selector: opt.selector,
        target: opt.target,
        label: opt.label,
      }),
    ]);
  rows.push([button("Close", { kind: "close" })]);
  return { text: `Harness · ${state.bot}`, rows, actions };
}

export function harnessConfirmMenu(
  bot: string,
  target: Pick<HarnessPickerOption, "key" | "selector" | "target" | "label">,
  revision?: symbol,
) {
  const { actions, button } = buttonFactory<HarnessMenuAction>("harness:v2:");
  const rows: InlineKeyboard = [
    [
      button("Switch with context", {
        consent: revision,
        kind: "confirm",
        key: target.key,
        selector: target.selector,
        target: target.target,
        label: target.label,
      }),
    ],
    [button("Back", { kind: "back" }), button("Close", { kind: "close" })],
  ];
  return {
    text:
      `Harness · ${bot}\nSwitch to ${target.label}?` +
      (revision ? "\nThe destination may retain temporary context." : ""),
    rows,
    actions,
  };
}
