import type { InlineKeyboard } from "../channels/channel.js";
import {
  buttonFactory,
  type CommandCategory,
} from "../channels/telegram-menu.js";
import { type ChatState, MENU_TTL_MS } from "./types.js";

/** Only /menu owns this message. Typed commands retain their standalone controls. */
export function panelRows(
  chat: ChatState,
  id: string | undefined,
  rows: InlineKeyboard,
  now: number,
  parent?: CommandCategory,
): InlineKeyboard {
  const panel = chat.commandMenu;
  if (!id || panel?.messageId !== id) return rows;
  const { actions, button } = buttonFactory<
    { category?: CommandCategory } | { close: true }
  >("menu:");
  // Replace only a standalone picker's final Cancel/Close, never a choice with that label.
  const content = rows.slice();
  const footer = content.at(-1);
  if (footer && ["Cancel", "Close"].includes(footer.at(-1)?.text ?? "")) {
    content.pop();
    if (footer.length > 1) content.push(footer.slice(0, -1));
  }
  content.push(
    [button(`← ${parent ?? "Menu"}`, { category: parent })],
    [button("Close", { close: true })],
  );
  panel.actions = actions;
  panel.expiresAt = now + MENU_TTL_MS;
  return content;
}
