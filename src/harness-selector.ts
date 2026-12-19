import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { BotConfig } from "./config.js";
import {
  commandPrefix,
  comparePresetLabels,
  presetArgs,
  PRESETS,
} from "./harnesses.js";
import type { listProfiles } from "./profiles.js";

/**
 * Reusable harness-first selector for setup, CLI (`fio setup harness`) and
 * Telegram `/harness`.
 *
 * Typed selectors require tags only to distinguish multiple named accounts.
 * Guided setup displays every tag. Legacy selection is always explicit.
 * Original profile UUIDs and login environments are preserved verbatim.
 */

export type HarnessAgentSpec = Pick<
  BotConfig["agent"],
  "command" | "args" | "env"
>;

/** A stable identity for one provider account (profile id, default account
 * or custom command). Used to isolate sessions and preferences. */
export function harnessKey(agent: HarnessAgentSpec, dataDir?: string) {
  const id = agent.env.FIO_PROFILE;
  if (id) return "profile:" + id;
  const match =
    /[\\/]harnesses[\\/]([a-z]+)[\\/]node_modules[\\/]\.bin[\\/]([^\\/]+)$/.exec(
      agent.command,
    );
  const preset = match && Object.hasOwn(PRESETS, match[1]) && match[1];
  if (
    preset &&
    PRESETS[preset].bin === match[2] &&
    JSON.stringify(agent.args) ===
      JSON.stringify(presetArgs(preset, commandPrefix(agent.command))) &&
    (!dataDir ||
      resolve(agent.command) ===
        resolve(
          dataDir,
          "harnesses",
          preset,
          "node_modules",
          ".bin",
          PRESETS[preset].bin,
        ))
  )
    return "default:" + preset;
  const digest = createHash("sha256")
    .update(JSON.stringify([agent.command, agent.args]))
    .digest("hex");
  return "custom:" + digest.slice(0, 16);
}

export interface HarnessChoice {
  /** Canonical harness-first selector: "claude", "claude personal", or "claude legacy". */
  selector: string;
  /** Preset ID from PRESETS ("codex", "claude", "pi", ...). */
  preset: string;
  /** Human-readable harness label ("Codex", "Claude Code", "Pi", ...). */
  harnessLabel: string;
  /** Account tag shown only when distinguishing multiple named accounts. */
  accountTag?: string;
  /** Original profile name from profiles/index.json for named profiles. */
  profileName?: string;
  /** True only for pre-existing default accounts (no FIO_PROFILE). */
  legacy: boolean;
  /** Stable isolation key ("profile:<uuid>" or "default:<preset>"). */
  key: string;
  /** Exact agent spec preserving original profile IDs and login paths. */
  agent: HarnessAgentSpec;
  /** Display label describing the harness (and legacy status when applicable). */
  label: string;
}

export interface HarnessGroup {
  preset: string;
  label: string;
  /** Named accounts under this harness. */
  named: HarnessChoice[];
  /** Installed legacy default account (never offered implicitly). */
  legacy?: HarnessChoice;
}

export interface HarnessCatalog {
  /** Installed harnesses grouped alphabetically by harness label. */
  groups: HarnessGroup[];
  /** Primary selectable named choices across all harnesses. */
  named: HarnessChoice[];
  /** Explicit-only legacy default choices across all harnesses. */
  legacy: HarnessChoice[];
  /** Every managed choice (named + legacy), for identifying existing bot configs. */
  all: HarnessChoice[];
}

type ManagedProfile = ReturnType<typeof listProfiles>[number];

export function buildHarnessCatalog(
  profiles: readonly ManagedProfile[],
): HarnessCatalog {
  const byPreset = new Map<string, ManagedProfile[]>();
  for (const profile of profiles) {
    if (!Object.hasOwn(PRESETS, profile.preset)) continue;
    const list = byPreset.get(profile.preset) ?? [];
    list.push(profile);
    byPreset.set(profile.preset, list);
  }
  const groups: HarnessGroup[] = [];
  const namedAll: HarnessChoice[] = [];
  const legacyAll: HarnessChoice[] = [];
  for (const preset of Object.keys(PRESETS).sort(comparePresetLabels)) {
    const entries = byPreset.get(preset);
    if (!entries?.length) continue;
    const harnessLabel = PRESETS[preset].label;
    const namedProfiles = entries.filter((p) => !!p.agent.env.FIO_PROFILE);
    const legacyProfile = entries.find((p) => !p.agent.env.FIO_PROFILE);
    const multi = namedProfiles.length > 1;
    const named: HarnessChoice[] = namedProfiles.map((p) => ({
      selector: multi ? `${preset} ${p.name}` : preset,
      preset,
      harnessLabel,
      ...(multi ? { accountTag: p.name } : {}),
      profileName: p.name,
      legacy: false,
      key: harnessKey(p.agent),
      agent: p.agent,
      label: harnessLabel,
    }));
    const legacy: HarnessChoice | undefined = legacyProfile
      ? {
          selector: `${preset} legacy`,
          preset,
          harnessLabel,
          ...(legacyProfile.alias ? { profileName: legacyProfile.alias } : {}),
          legacy: true,
          key: harnessKey(legacyProfile.agent),
          agent: legacyProfile.agent,
          label: `${harnessLabel} legacy default account`,
        }
      : undefined;
    groups.push({ preset, label: harnessLabel, named, legacy });
    namedAll.push(...named);
    if (legacy) legacyAll.push(legacy);
  }
  return {
    groups,
    named: namedAll,
    legacy: legacyAll,
    all: [...namedAll, ...legacyAll],
  };
}

export function matchesHarnessAgent(
  managed: HarnessAgentSpec,
  current: HarnessAgentSpec,
) {
  return (
    (managed.command === current.command ||
      (isAbsolute(current.command) &&
        resolve(managed.command) === resolve(current.command))) &&
    JSON.stringify(managed.args) === JSON.stringify(current.args) &&
    managed.env.FIO_PROFILE === current.env.FIO_PROFILE
  );
}

// Setup displays tags even when the shorter typed selector is unambiguous.
export function setupHarnessLabel(choice: HarnessChoice) {
  return choice.legacy
    ? `${choice.harnessLabel} (legacy default)`
    : `${choice.harnessLabel} · ${choice.profileName}`;
}

export function currentHarnessChoice(
  catalog: HarnessCatalog,
  current: string | HarnessAgentSpec,
): HarnessChoice | undefined {
  if (typeof current === "string")
    return catalog.all.find((choice) => choice.key === current);
  return catalog.all.find((choice) =>
    matchesHarnessAgent(choice.agent, current),
  );
}

export type HarnessSelectionResult =
  { ok: true; choice: HarnessChoice } | { ok: false; message: string };

const UNKNOWN_HARNESS =
  "Unknown harness. Use /harness to list available harnesses.";

export function resolveHarnessSelection(
  catalog: HarnessCatalog,
  input: string,
  options: { legacy?: boolean } = {},
): HarnessSelectionResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, message: UNKNOWN_HARNESS };

  if (options.legacy) {
    const preset = trimmed.toLowerCase();
    if (!Object.hasOwn(PRESETS, preset))
      return {
        ok: false,
        message:
          "Use --legacy with a harness name only, such as --use claude --legacy.",
      };
    const group = catalog.groups.find((g) => g.preset === preset);
    if (!group?.legacy) return { ok: false, message: UNKNOWN_HARNESS };
    return { ok: true, choice: group.legacy };
  }

  // Unambiguous explicit legacy prefixes/suffixes (even if a profile is named "legacy").
  const explicitLegacy =
    /^legacy:([a-z]+)$/i.exec(trimmed) ?? /^([a-z]+):legacy$/i.exec(trimmed);
  if (explicitLegacy) {
    const preset = explicitLegacy[1]!.toLowerCase();
    const group = catalog.groups.find((g) => g.preset === preset);
    if (!group?.legacy) return { ok: false, message: UNKNOWN_HARNESS };
    return { ok: true, choice: group.legacy };
  }

  const parts = /^([^\s:]+)(?:(?:\s+|:\s*)(.+))?$/.exec(trimmed);
  const head = parts?.[1]?.toLowerCase() ?? "";
  const tail = parts?.[2]?.trim();

  if (!Object.hasOwn(PRESETS, head)) {
    const oldDefault = /^([a-z]+)-default$/i.exec(trimmed);
    if (oldDefault) {
      const preset = oldDefault[1]!.toLowerCase();
      if (catalog.groups.some((g) => g.preset === preset && g.legacy))
        return {
          ok: false,
          message: `Unknown harness. For a pre-existing default account, use the explicit legacy path: ${preset} legacy.`,
        };
    }
    const byProfile = catalog.named.filter(
      (c) => c.profileName?.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byProfile.length) {
      const examples = byProfile.map((c) => `"${c.selector}"`).join(" or ");
      return {
        ok: false,
        message: `Use a harness-first selector such as ${examples} instead of a profile name. Use /harness to list available harnesses.`,
      };
    }
    return { ok: false, message: UNKNOWN_HARNESS };
  }

  const group = catalog.groups.find((g) => g.preset === head);
  if (!group) return { ok: false, message: UNKNOWN_HARNESS };

  const noAccount =
    head === "gemini"
      ? "No named Gemini CLI account is configured. Use the explicit legacy path: gemini legacy."
      : `No named ${group.label} account is configured. Create and sign in to one in fio setup, or use the explicit legacy path: ${head} legacy.`;
  if (!tail) {
    if (group.named.length === 1) return { ok: true, choice: group.named[0]! };
    if (group.named.length > 1)
      return {
        ok: false,
        message: `Multiple ${group.label} accounts are configured. Choose one: ${group.named.map((c) => c.selector).join(", ")}.`,
      };
    return {
      ok: false,
      message: noAccount,
    };
  }

  const matched = group.named.filter(
    (c) => c.profileName?.toLowerCase() === tail.toLowerCase(),
  );
  if (matched.length === 1) return { ok: true, choice: matched[0]! };
  if (matched.length > 1)
    return {
      ok: false,
      message:
        "Ambiguous harness account name. Rename the profile in fio setup.",
    };

  if (tail.toLowerCase() === "legacy") {
    if (group.legacy) return { ok: true, choice: group.legacy };
    return { ok: false, message: UNKNOWN_HARNESS };
  }

  if (group.named.length > 0)
    return {
      ok: false,
      message: `Unknown ${group.label} account. Available: ${group.named.map((c) => c.selector).join(", ")}.`,
    };
  return {
    ok: false,
    message: noAccount,
  };
}

export function formatHarnessList(
  catalog: HarnessCatalog,
  options: { bot: string; currentKey: string; includeHints?: boolean },
): string {
  const { bot, currentKey, includeHints = true } = options;
  const lines = [`Harness for ${bot}:`];
  if (!currentHarnessChoice(catalog, currentKey))
    lines.push("• custom ACP agent (current, not managed)");
  for (const group of catalog.groups) {
    const showLegacy = group.legacy?.key === currentKey;
    if (!group.named.length && !showLegacy) continue;
    lines.push(group.label);
    for (const choice of group.named)
      lines.push(
        `• ${choice.selector}${choice.key === currentKey ? " (current)" : ""}`,
      );
    if (showLegacy && group.legacy)
      lines.push(
        `• ${group.legacy.selector} — legacy default account (current)`,
      );
  }
  if (!catalog.named.length)
    lines.push("No named harness accounts configured. Use fio setup.");
  if (includeHints) {
    lines.push(
      `Switch: /harness use <harness> (CLI: fio setup harness --bot ${bot} --use <harness>)`,
    );
    if (catalog.legacy.length)
      lines.push(
        "Legacy default accounts require explicit selection: <harness> legacy",
      );
  }
  return lines.join("\n");
}

export function formatHarnessLabel(
  catalog: HarnessCatalog,
  currentKey: string,
): string {
  const choice = currentHarnessChoice(catalog, currentKey);
  if (!choice) return "custom ACP agent (not managed)";
  return choice.legacy
    ? `${choice.selector} — ${choice.harnessLabel} (legacy default account)`
    : `${choice.selector} — ${choice.harnessLabel}`;
}

export function formatCurrentHarness(
  catalog: HarnessCatalog,
  currentKey: string,
): string {
  return `Current harness: ${formatHarnessLabel(catalog, currentKey)}`;
}
