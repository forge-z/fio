import { randomBytes } from "node:crypto";
import type { selector, Choices } from "../agents/options.js";
import type {
  HarnessPickerOption,
  HarnessPickerState,
} from "../harness-switch.js";
import type { CommandName, TelegramMenuEntry } from "../relay/commands.js";
import type { InlineKeyboard } from "./channel.js";

const PAGE_SIZE = 8;
type Action = { value: string } | { page: number } | "back" | "cancel";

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
  | { kind: "models" }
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

const COMMAND_CATEGORIES = {
  Session: ["start", "stop", "new"],
  Memory: ["remember", "recall", "forget", "memory"],
  Tools: ["crons", "telemetry", "skill"],
} as const satisfies Record<string, readonly CommandName[]>;

export type CommandCategory =
  keyof typeof COMMAND_CATEGORIES | "Help" | "Status";
type CommandMenuAction =
  { command: CommandName } | { category?: CommandCategory } | { close: true };

export function commandMenu(
  entries: readonly TelegramMenuEntry[],
  category?: CommandCategory,
  status?: string,
) {
  const { actions, button } = buttonFactory<CommandMenuAction>("menu:");
  const rows: InlineKeyboard = [];
  const commands = new Set(entries.map((item) => item.command));
  const buttons = (names: readonly CommandName[]) =>
    names
      .filter((name) => commands.has(name))
      .map((command) =>
        button(command[0]!.toUpperCase() + command.slice(1), { command }),
      );
  let text = category ? "Fio · " + category : "Fio";
  if (!category) {
    const primary = buttons(["model", "thinking"]);
    if (primary.length) rows.push(primary);
    rows.push([button("Tools", { category: "Tools" })]);
    rows.push([
      button("Status", { category: "Status" }),
      button("Help", { category: "Help" }),
    ]);
  } else {
    if (category === "Status") {
      text += "\n\n" + (status ?? "Unavailable").slice(0, 3900);
      rows.push([button("Refresh", { category: "Status" })]);
    } else if (category === "Help") {
      text +=
        "\n\nSend a message to chat. Choose Model or Thinking to adjust the agent. Open Tools for sessions, memory and schedules. Type /help for the full command list.";
    } else {
      if (category === "Tools")
        for (const group of ["Session", "Memory"] as const) {
          if (COMMAND_CATEGORIES[group].some((name) => commands.has(name)))
            rows.push([button(group, { category: group })]);
        }
      for (const entry of buttons(COMMAND_CATEGORIES[category]))
        rows.push([entry]);
    }
    rows.push([
      category === "Session" || category === "Memory"
        ? button("← Tools", { category: "Tools" })
        : button("← Menu", {}),
    ]);
  }
  rows.push([button("Close", { close: true })]);
  return {
    text,
    rows,
    actions,
  };
}

export function selectionMenu(
  field: keyof Choices,
  option: NonNullable<ReturnType<typeof selector>>,
  page = 0,
  modelPicker = false,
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
  rows.push([
    ...(modelPicker ? [button("← Harness", "back")] : []),
    button("Cancel", "cancel"),
  ]);
  const count = pages > 1 ? ` · ${page + 1}/${pages}` : "";
  const text = `Current ${field}: ${option.current}\nChoose ${field}${count}`;
  return { text, rows, actions };
}

export function harnessPickerMenu(
  state: HarnessPickerState,
  modelPicker = false,
) {
  const { actions, button } = buttonFactory<HarnessMenuAction>("harness:");
  const rows: InlineKeyboard = [...state.options]
    .sort((a, b) =>
      a.label.localeCompare(b.label, "en", { sensitivity: "base" }),
    )
    .map((opt) => [
      button(
        `${opt.current ? "✓ " : ""}${opt.label}`,
        opt.current && modelPicker
          ? { kind: "models" }
          : {
              kind: "pick",
              key: opt.key,
              selector: opt.selector,
              target: opt.target,
              label: opt.label,
            },
      ),
    ]);
  rows.push([button("Close", { kind: "close" })]);
  return {
    text: modelPicker
      ? `Model · ${state.bot}\nChoose a harness`
      : `Harness · ${state.bot}`,
    rows,
    actions,
  };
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
