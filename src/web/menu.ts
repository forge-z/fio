// Port of pi-bot's scripts/setup-model.mjs (MIT, Copyright (c) 2026 ForgeZ).
import { SECTION_END, sectionAction } from "../setup-menu.js";
import { readWeb, resolveKeys, validKey } from "./config.js";
import {
  WEB_CHOICES,
  WEB_KEY_ENV,
  WEB_PROVIDER_LABELS,
  type RemoteWebProvider,
  type WebProvider,
} from "./providers.js";

type Ask = (prompt: string, hidden?: boolean) => Promise<string>;
const providers = WEB_CHOICES.extract.filter(
  (p): p is Shared => p !== "local" && WEB_CHOICES.search.includes(p),
);
type Shared = Exclude<(typeof WEB_CHOICES.extract)[number], "local">;

function names(order: readonly WebProvider[]) {
  return order.map((p) => WEB_PROVIDER_LABELS[p]).join(" → ") || "None";
}

export type WebSettings = ReturnType<typeof readWeb>;

/** Stage web settings: s returns the edited copy, b returns undefined. */
export async function webMenu(
  initial: WebSettings,
  env: NodeJS.ProcessEnv,
  ask: Ask,
  show: (text: string) => void,
): Promise<WebSettings | undefined> {
  const draft = structuredClone(initial);
  const keys = () => resolveKeys({ ...draft, search: WEB_CHOICES.search }, env);
  const choice = async () => (await ask("Choice: ")).trim().toLowerCase();

  async function askSecret(provider: RemoteWebProvider) {
    const name = WEB_KEY_ENV[provider];
    show(
      `${name}_FILE and ${name} take precedence over a saved key. Enter keeps the saved key. Type - to remove it.`,
    );
    const value = (
      await ask(`${WEB_PROVIDER_LABELS[provider]} API key (hidden): `, true)
    ).trim();
    if (value === "b") return false;
    if (value === "-") delete draft.keys[provider];
    else if (validKey(value)) draft.keys[provider] = value;
    else if (value) show("Invalid key. The previous key was kept.");
    if (!keys()[provider])
      show(
        `No key available. Check ${name}_FILE or enter a key to enable this provider.`,
      );
  }

  show(
    "Search & extract for all bots. Both operations use the same providers. External services receive queries or URLs and may charge per request.",
  );
  for (;;) {
    const available = keys();
    const describe = (p?: RemoteWebProvider) =>
      p
        ? `${WEB_PROVIDER_LABELS[p]} (${available[p] ? "key available" : "no key"})`
        : "None";
    const shared =
      draft.search.length <= 2 && draft.search.join() === draft.extract.join();
    const order: Shared[] = shared
      ? draft.search.filter((p): p is Shared => p !== "brave")
      : [];
    if (!shared) {
      show(
        `Current search providers: ${names(draft.search)}\nCurrent extraction providers: ${names(draft.extract)}`,
      );
      show(
        "Selecting a primary provider or None replaces both lists. Enter keeps the existing lists.",
      );
    }
    show(
      `1 - Primary provider  ${shared ? describe(order[0]) : "Separate lists"}\n2 - Fallback provider ${shared ? describe(order[1]) : "Separate lists"}`,
    );
    show(SECTION_END);
    const input = await choice();
    const action = sectionAction(input);
    if (action === "back") return undefined;
    if (action === "save") return draft;
    if (!input) continue;
    if (input !== "1" && input !== "2") {
      show("Choose a provider slot or a menu action.");
      continue;
    }
    const slot = Number(input) - 1;
    if (slot === 1 && !order.length) {
      show("Choose a primary provider first.");
      continue;
    }
    providers.forEach((p, i) => show(`${i + 1} - ${describe(p)}`));
    show(
      "0 - None" +
        (slot === 0 ? " (also removes fallback)" : "") +
        "\nb - Back",
    );
    for (;;) {
      const answer = await choice();
      if (!answer || sectionAction(answer) === "back") break;
      if (answer === "0" || answer === "none") order.splice(slot);
      else {
        const p = providers.find(
          (p, i) => answer === p || answer === String(i + 1),
        );
        if (!p || p === order[1 - slot]) {
          show("Choose a provider from the list without repeating a provider.");
          continue;
        }
        if ((await askSecret(p)) === false) break;
        order[slot] = p;
      }
      draft.search = order;
      draft.extract = order;
      break;
    }
  }
}
