// Adapted from the pi-bot setup loop (scripts/setup-model.mjs, MIT, ForgeZ).
import { isMap, isSeq, type Document, type YAMLMap } from "yaml";
import { selectOption } from "./agent-wizard.js";
import { ChoiceError } from "./agents/options.js";
import {
  agentEnv,
  inspectConfig,
  teamTags,
  validMemoryReview,
  type BotConfig,
  type ParseOptions,
} from "./config.js";
import {
  buildHarnessCatalog,
  currentHarnessChoice,
  setupHarnessLabel,
  harnessKey,
  resolveHarnessSelection,
  type HarnessAgentSpec,
  type HarnessCatalog,
} from "./harness-selector.js";
import { harnessChanged, savedDefaults } from "./harness-switch.js";
import { AgentAuthError, checkCommand } from "./manage.js";
import {
  DEFAULT_HANDOFF_TTL_HOURS,
  validHandoffTtl,
} from "./memory/handoff.js";
import { resolveMemoryHarness } from "./memory/harness.js";
import { listProfiles, managedDefaults } from "./profiles.js";
import { mcpMenu, warnPiHttp } from "./mcp-wizard.js";
import { newRef, readSecret } from "./secrets.js";
import { SECTION_END, sectionAction } from "./setup-menu.js";
import { parseAcpArgs, parseTelegramUserIds } from "./setup-shared.js";
import {
  inspectSkill,
  MAX_SKILLS,
  skillsRoot,
  validSkillName,
} from "./skills.js";
import type { webMenu } from "./web/setup.js";

export type Ask = (label: string, fallback?: string) => Promise<string>;
export type Input = {
  signal?: AbortSignal;
  discardPaste?: () => Promise<void>;
  ask: Ask;
  read: Parameters<typeof webMenu>[2];
};
export type Status = ReturnType<typeof inspectConfig>;

function skillsDraft(bot: YAMLMap) {
  const config = bot.get("skills");
  const catalog = isMap(config) ? config.get("catalog") : undefined;
  return {
    enabled: isMap(config) && config.get("enabled") === true,
    procedure_promotion:
      isMap(config) && config.get("procedure_promotion") === true,
    catalog: isSeq(catalog)
      ? catalog.items.flatMap((_, i) => {
          const name = catalog.get(i);
          return typeof name === "string" ? [name] : [];
        })
      : [],
  };
}

async function editSkills(
  io: Input,
  doc: Document,
  bot: YAMLMap,
  root: string,
) {
  const draft = skillsDraft(bot);
  const initial = JSON.stringify(draft);
  for (;;) {
    console.log(`\nSkills · ${draft.enabled ? "On" : "Off"}\nCatalog: ${root}`);
    if (!draft.catalog.length) console.log("No skills in this bot's catalog.");
    for (const [i, name] of draft.catalog.entries()) {
      const { entry, issues } = inspectSkill(root, name);
      console.log(
        `  ${i + 1}. ${JSON.stringify(name)} — ${entry?.description ?? issues.join(" ")}`,
      );
    }
    console.log(
      `1 - ${draft.enabled ? "Disable" : "Enable"} skills\n2 - Add skill\n3 - Remove skill\n4 - ${draft.procedure_promotion ? "Disable" : "Enable"} procedure promotion\n${SECTION_END}`,
    );
    const choice = (await io.ask("Choice")).trim();
    const action = sectionAction(choice);
    if (action === "back") return;
    if (action === "save") {
      if (JSON.stringify(draft) !== initial) {
        const { procedure_promotion, ...settings } = draft;
        bot.set(
          "skills",
          doc.createNode({
            ...settings,
            ...(procedure_promotion && { procedure_promotion }),
          }),
        );
      }
      return;
    }
    if (choice === "1") draft.enabled = !draft.enabled;
    else if (choice === "4")
      draft.procedure_promotion = !draft.procedure_promotion;
    else if (choice === "2") {
      const name = (
        await io.ask("Skill directory name (Enter cancels)")
      ).trim();
      if (!name) continue;
      if (!validSkillName(name))
        console.log(
          "Use 1–64 lowercase letters, digits or single hyphens, starting and ending with a letter or digit.",
        );
      else if (draft.catalog.includes(name))
        console.log("That skill is already in this bot's catalog.");
      else if (draft.catalog.length >= MAX_SKILLS)
        console.log(`A bot can have up to ${MAX_SKILLS} skills.`);
      else draft.catalog.push(name);
    } else if (choice === "3" && draft.catalog.length) {
      const value = (
        await io.ask("Skill number to remove (Enter cancels)")
      ).trim();
      if (!value) continue;
      const index = Number(value) - 1;
      if (
        !/^\d+$/.test(value) ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= draft.catalog.length
      )
        console.log("Choose a number from this bot's catalog.");
      else draft.catalog.splice(index, 1);
    }
  }
}

export const GATEWAY_LABELS: Record<string, string> = {
  telegram: "Telegram",
  whatsapp_agent: "WhatsApp Agent Platform",
  console: "Console",
};

function telegramId(token?: string) {
  return /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token?.trim() ?? "")?.[1];
}
export function sameTelegramBot(
  oldName: string | undefined,
  newName: string,
  env: NodeJS.ProcessEnv,
) {
  const id = oldName && telegramId(env[oldName]);
  return !!id && id === telegramId(env[newName]);
}
function draftAgentSpec(bot: YAMLMap): HarnessAgentSpec | undefined {
  const command = bot.getIn(["agent", "command"]);
  if (typeof command !== "string" || !command) return undefined;
  const rawArgs = bot.getIn(["agent", "args"]);
  const args = isSeq(rawArgs)
    ? rawArgs.items
        .map((_, i) => rawArgs.get(i))
        .filter((v): v is string => typeof v === "string")
    : [];
  const rawEnv = bot.getIn(["agent", "env"]);
  const env: Record<string, string> = {};
  if (isMap(rawEnv)) {
    for (const { key } of rawEnv.items) {
      const k = String(key);
      const v = rawEnv.get(k);
      if (typeof v === "string") env[k] = v;
    }
  }
  return { command, args, env };
}
function accountLabel(bot: YAMLMap, catalog: HarnessCatalog) {
  const spec = draftAgentSpec(bot);
  if (!spec) return "Required";
  const choice = currentHarnessChoice(catalog, spec);
  const label = choice
    ? setupHarnessLabel(choice)
    : "custom ACP agent (not managed)";
  const model = bot.getIn(["agent", "model"]);
  const effort = bot.getIn(["agent", "effort"]);
  return (
    label +
    (typeof model === "string" ? " · " + model : "") +
    (typeof effort === "string" ? " · thinking " + effort : "")
  );
}
/** Returns "changed", "kept" (Enter on a current harness) or undefined. */
async function chooseHarness(
  io: Input,
  doc: Document,
  bot: YAMLMap,
  catalog: HarnessCatalog,
  context: {
    defaults: Set<string>;
    creating: boolean;
    dataDir: string;
    botName?: string;
    initial?: { key: string; managed: boolean; agent: YAMLMap };
  },
) {
  const spec = draftAgentSpec(bot);
  const currentKey = spec ? harnessKey(spec, context.dataDir) : undefined;
  const currentChoice = spec ? currentHarnessChoice(catalog, spec) : undefined;
  const numbered = [
    ...catalog.named,
    ...catalog.legacy.filter(
      (choice) =>
        context.defaults.has(choice.preset) ||
        choice.key === currentChoice?.key,
    ),
  ];
  console.log("\nHarness");
  numbered.forEach((choice, i) =>
    console.log(
      `${i + 1} - ${setupHarnessLabel(choice)}${choice === currentChoice ? " (current)" : ""}`,
    ),
  );
  const unused = catalog.groups.filter(
    (group) =>
      !group.named.length && group.legacy && !numbered.includes(group.legacy),
  );
  for (const group of unused)
    console.log(`  • ${group.label} · installed, no named account`);
  if (unused.length) console.log("Add an account in Harnesses first.");
  else if (!numbered.length)
    console.log("Create an account in Harnesses first.");
  console.log(
    `c - Custom installed ACP executable${currentKey && !currentChoice ? " (current)" : ""}`,
  );
  const trimmed = (
    await io.ask(currentKey ? "Harness (Enter keeps current)" : "Harness")
  ).trim();
  if (!trimmed) return currentKey ? "kept" : undefined;
  if (sectionAction(trimmed) === "back") return;
  const custom = trimmed.toLowerCase() === "c";
  let agent: HarnessAgentSpec | undefined;
  let selectedKey: string | undefined;
  if (custom) {
    const command = (await io.ask("Installed ACP executable")).trim();
    if (!command || sectionAction(command) === "back") return;
    try {
      checkCommand(command);
    } catch (error) {
      console.log(
        error instanceof Error
          ? error.message
          : "MCP and agent setup require an installed executable. Package runners are disabled.",
      );
      return;
    }
    const args = parseAcpArgs(
      await io.ask("Arguments as a JSON list", "[]"),
      "",
    );
    agent = { command, args, env: {} };
    selectedKey = harnessKey(agent, context.dataDir);
  } else if (/^[1-9]\d*$/.test(trimmed)) {
    const choice = numbered[Number(trimmed) - 1];
    if (!choice) {
      console.log("Invalid choice.");
      return;
    }
    agent = choice.agent;
    selectedKey = choice.key;
  } else {
    const resolved = resolveHarnessSelection(catalog, trimmed);
    if (!resolved.ok) {
      console.log(resolved.message);
      return;
    }
    agent = resolved.choice.agent;
    selectedKey = resolved.choice.key;
  }
  if (!agent || !selectedKey) return;
  if (currentChoice && selectedKey === currentChoice.key && !custom)
    return "kept";
  if (
    !context.creating &&
    context.initial &&
    context.initial.managed &&
    selectedKey === context.initial.key &&
    !custom
  ) {
    bot.set("agent", context.initial.agent.clone());
    return "changed";
  }
  if (!isMap(bot.get("agent"))) bot.set("agent", doc.createNode({}));
  for (const [name, value] of Object.entries(agent))
    bot.setIn(["agent", name], doc.createNode(value));
  let restored: { model?: string; effort?: string } = {};
  if (!context.creating && context.botName) {
    try {
      restored = savedDefaults(context.dataDir, context.botName, selectedKey);
    } catch {
      restored = {};
    }
  }
  for (const field of ["model", "effort"] as const)
    if (restored[field] === undefined) bot.deleteIn(["agent", field]);
    else bot.setIn(["agent", field], restored[field]);
  return "changed";
}

async function gateway(
  io: Input,
  doc: Document,
  bot: YAMLMap,
  pending: Map<string, string>,
  dir: string,
  guard: (type: string) => string | undefined,
  creating: boolean,
  draft: EditorContext["draft"],
) {
  const current = bot.get("channel");
  const currentType = isMap(current) ? current.get("type") : undefined;
  const fallback =
    currentType === "telegram"
      ? "1"
      : currentType === "whatsapp_agent"
        ? "2"
        : currentType === undefined && !creating
          ? "3"
          : undefined;
  console.log(
    "\nGateway\n1 - Telegram\n2 - WhatsApp Agent Platform\n3 - None (headless; requires Team tags)",
  );
  const pick = (
    await io.ask(fallback ? "Gateway (Enter keeps current)" : "Gateway")
  )
    .trim()
    .toLowerCase();
  if (!pick || sectionAction(pick) === "back") return;
  const type =
    pick === "1"
      ? "telegram"
      : pick === "2"
        ? "whatsapp_agent"
        : pick === "3" || pick === "none"
          ? "none"
          : undefined;
  if (!type) {
    console.log("Invalid choice.");
    return;
  }
  // Refuse an infeasible change before asking for any secret.
  const refusal = guard(type);
  if (refusal) {
    console.log(refusal);
    return;
  }
  if (type === "none") {
    if (isMap(current)) {
      const oldEnv = current.get("token_env");
      if (typeof oldEnv === "string") pending.delete(oldEnv);
    }
    bot.delete("channel");
    const teams = bot.get("teams");
    const hasTeams = isSeq(teams) && teams.items.length > 0;
    console.log(
      hasTeams
        ? "Gateway set to None (headless)."
        : "Gateway set to None (headless). Add at least one Team tag before saving.",
    );
    return;
  }
  const same = isMap(current) && current.get("type") === type;
  const channel = (
    same ? current.clone() : doc.createNode({ type })
  ) as YAMLMap;
  const old =
    channel.get("token_env") ??
    (type === "telegram" ? "TELEGRAM_BOT_TOKEN" : "WA_AGENT_TOKEN");
  let oldValue: string | undefined;
  if (same && typeof old === "string") {
    oldValue = pending.get(old);
    if (!oldValue)
      try {
        oldValue = readSecret(dir, old) ?? process.env[old]?.trim();
      } catch {
        /* Unavailable credentials cannot prove identity. */
      }
    if (type === "telegram" && !oldValue)
      console.log(
        "The current token is unavailable here, so replacing it cannot be verified against the previous Telegram bot ID. Enter keeps it.",
      );
  }
  const keep = same ? ", Enter keeps current" : "";
  const token = (
    await io.read(
      type === "telegram"
        ? `Telegram bot token (hidden${keep}): `
        : `Official WhatsApp agent token (hidden${keep}): `,
      true,
    )
  ).trim();
  if (!token && !same) {
    console.log("Enter a token to configure this gateway.");
    return;
  }
  if (
    token &&
    (!/^[!-~]{1,4096}$/.test(token) ||
      (type === "telegram" && !telegramId(token)))
  ) {
    console.log("Invalid gateway token.");
    return;
  }
  let confirmedTelegramReplacement = false;
  if (
    token &&
    same &&
    type === "telegram" &&
    telegramId(oldValue) !== telegramId(token)
  ) {
    const oldId = telegramId(oldValue);
    const newId = telegramId(token)!;
    console.log(
      oldId
        ? `Telegram bot identity changed (${oldId} -> ${newId}). The polling offset will reset on restart; existing chats, memory and schedules stay on this bot.`
        : `Cannot verify the previous Telegram bot ID (current token unavailable). Switching to bot ${newId} will reset the polling offset on restart if it is a different bot.`,
    );
    const confirm = (await io.ask("Replace Telegram bot? (y/N)"))
      .trim()
      .toLowerCase();
    if (confirm !== "y" && confirm !== "yes") {
      console.log("Telegram token change discarded.");
      return;
    }
    confirmedTelegramReplacement = true;
  }
  if (type === "telegram") {
    const rawIds = channel.get("allowed_user_ids");
    const currentIds =
      same && isSeq(rawIds)
        ? rawIds.items
            .map((_, i) => rawIds.get(i))
            .filter(Number.isSafeInteger)
            .join(", ")
        : "";
    const entered = (
      await io.ask(
        same
          ? `Telegram user IDs (comma-separated, Enter keeps${currentIds ? ` ${currentIds}` : " none"})`
          : "Telegram user IDs (comma-separated)",
      )
    ).trim();
    if (entered) {
      let ids: number[];
      try {
        ids = parseTelegramUserIds(entered);
        if (!ids.length) throw new Error();
      } catch {
        console.log("Use positive numeric Telegram user IDs.");
        return;
      }
      channel.set("allowed_user_ids", doc.createNode(ids));
    } else if (!same) {
      console.log("A Telegram user ID is required.");
      return;
    }
  } else if (!same)
    console.log("With no explicit allowlist, the first sender pairs as owner.");
  if (token) {
    const ref = newRef(type);
    pending.set(ref, token);
    channel.set("token_env", ref);
    if (same && type === "telegram") {
      if (confirmedTelegramReplacement) draft.replacedTelegramTokenRef = ref;
      else delete draft.replacedTelegramTokenRef;
    }
  }
  if (isMap(current)) {
    const previous = current.get("token_env");
    if (typeof previous === "string" && channel.get("token_env") !== previous)
      pending.delete(previous);
  }
  bot.set("channel", channel);
}

export type EditorContext = {
  index: number;
  /** The saved bot this draft edits; absent for a new bot. */
  saved?: BotConfig;
  status: Status;
  options: ParseOptions;
  pending: Map<string, string>;
  taken: (name: string) => boolean;
  requireFresh: (bot: BotConfig, dir: string) => void;
  draft: { explicitChoices: boolean; replacedTelegramTokenRef?: string };
};

/** The common bot editor. Returns "save" to stage the draft or "back". */
export async function editBot(
  io: Input,
  doc: Document,
  bot: YAMLMap,
  ctx: EditorContext,
): Promise<"save" | "back"> {
  const { index, status, options, pending, requireFresh, draft } = ctx;
  const creating = !ctx.saved;
  const preview = () =>
    inspectConfig(doc.toString(), { ...options, editing: true, pending });
  let profiles: ReturnType<typeof listProfiles> = [];
  try {
    profiles = listProfiles(status.dataDir, status.bots, status);
  } catch {
    console.log(
      "Managed profiles unavailable. Check storage paths and the profile index.",
    );
  }
  const catalog = buildHarnessCatalog(profiles);
  const defaults = managedDefaults(
    status,
    catalog.legacy.map((c) => c.preset),
  );
  const initialAgent = bot.get("agent");
  const initialSpec = ctx.saved ? draftAgentSpec(bot) : undefined;
  const initial =
    initialSpec && isMap(initialAgent)
      ? {
          key: harnessKey(initialSpec, status.dataDir),
          managed: !!currentHarnessChoice(catalog, initialSpec),
          agent: initialAgent.clone() as YAMLMap,
        }
      : undefined;
  const name = () => {
    const value = bot.get("name") ?? ctx.saved?.name;
    return typeof value === "string" && value ? value : undefined;
  };
  function gatewayLabel() {
    const type = bot.getIn(["channel", "type"]);
    if (type === "telegram") {
      const ids = bot.getIn(["channel", "allowed_user_ids"]);
      const users = isSeq(ids)
        ? ids.items.map((_, i) => ids.get(i)).filter(Number.isSafeInteger)
        : [];
      return (
        "Telegram · " + (users.length ? users.join(", ") : "no users allowed")
      );
    }
    if (typeof type === "string") return GATEWAY_LABELS[type] ?? type;
    const teams = bot.get("teams");
    const hasTeams = isSeq(teams) && teams.items.length > 0;
    return creating && !hasTeams ? "Required (or Team)" : "None";
  }
  async function askName() {
    for (;;) {
      const current = name();
      const value = (
        await io.ask(current ? "Bot name (Enter keeps current)" : "Bot name")
      ).trim();
      if (!value) return;
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(value) || ctx.taken(value)) {
        console.log(
          "Choose a unique name of up to 32 letters, digits, underscores or hyphens.",
        );
        continue;
      }
      const previous = bot.get("name");
      bot.set("name", value);
      const config = preview();
      let reason: string | undefined;
      if (
        config.errors[index].some((issue) =>
          /retired|overlap|cannot resolve|database/.test(issue),
        )
      )
        reason =
          "The name or storage location is reserved. Choose another name.";
      else
        try {
          requireFresh(config.bots[index], status.dataDir);
        } catch {
          reason = "That bot already has data. Choose another name.";
        }
      if (!reason) return;
      if (previous === undefined) bot.delete("name");
      else bot.set("name", previous);
      console.log(reason);
    }
  }
  // Probe the draft's own ACP afresh for each option, so Thinking reflects
  // the model just chosen rather than a stale saved one.
  async function chooseOptions() {
    for (const field of ["model", "effort"] as const) {
      try {
        const config = preview();
        const agent = config.bots[index];
        const issues = config.errors[index].filter(
          (issue) =>
            !(
              creating &&
              issue.includes(
                "must configure a gateway channel or at least one team tag",
              )
            ),
        );
        if (!agent?.agent.command || issues.length) {
          console.log(
            "Model and thinking stay at agent defaults until the bot settings are valid:\n" +
              issues.join("\n"),
          );
          return;
        }
        if (creating) requireFresh(agent, status.dataDir);
        // Root save refuses this switch; never start ACP with an unsaved
        // credential staged anywhere in the draft.
        const text = doc.toString();
        if (
          ctx.saved &&
          harnessChanged(ctx.saved, agent, status.dataDir) &&
          [...pending.keys()].some((ref) => text.includes(ref))
        ) {
          console.log(
            "Save gateway or MCP credential changes separately before switching this bot's harness. Model and thinking stay at agent defaults.",
          );
          return;
        }
        const value = await selectOption(
          io.ask,
          agent,
          config.bots,
          field,
          config.dataDir,
          io.signal,
        );
        if (value) draft.explicitChoices = true;
        if (value && value !== agent.agent[field]) {
          bot.setIn(["agent", field], value);
          if (field === "model" && agent.agent.effort)
            bot.deleteIn(["agent", "effort"]);
        }
      } catch (error) {
        io.signal?.throwIfAborted();
        console.log(
          error instanceof AgentAuthError || error instanceof ChoiceError
            ? error.message
            : "Cannot inspect ACP options. Check the harness, login, workspace and bot settings.",
        );
        console.log("Model and thinking keep their current values.");
        return;
      }
    }
  }
  function gatewayGuard(type: string) {
    const saved = ctx.saved;
    // Root save refuses a different WhatsApp token for a bot with history.
    const waToken =
      saved?.channel?.type === "whatsapp_agent" && type === "whatsapp_agent";
    if (
      !saved?.channel ||
      (saved.channel.type === type && !waToken) ||
      saved.channel.type === "console"
    )
      return;
    try {
      requireFresh(saved, status.dataDir);
    } catch {
      if (waToken)
        return `${saved.name} already has WhatsApp history, so its token cannot be replaced and this bot keeps its gateway. Create a new bot for a different WhatsApp agent.`;
      if (type === "none")
        return `${saved.name} already has history or data on ${GATEWAY_LABELS[saved.channel.type] ?? saved.channel.type}. Removing its gateway would strand that history, so this bot keeps its gateway. Create a new bot without a gateway instead.`;
      return `${saved.name} already has history or data on ${GATEWAY_LABELS[saved.channel.type] ?? saved.channel.type}. Changing its gateway would mix that history, so this bot keeps its gateway. Create a new bot for ${GATEWAY_LABELS[type]} instead.`;
    }
  }
  const [harnessChoice, gatewayKey, mcpKey, teamKey, handoffKey] = creating
    ? ["2", "3", "4", "5", "6"]
    : ["1", "2", "3", "4", "5"];
  const reviewKey = "r";
  const skillsKey = "k";
  const telegramMenuKey = "t";
  for (;;) {
    const servers = bot.get("mcp_servers");
    const count = isSeq(servers) ? servers.items.length : 0;
    const teams = bot.get("teams");
    const tags = isSeq(teams) ? teams.toJSON().join(", ") : "";
    const reviewer = bot.get("memory_review");
    const skills = skillsDraft(bot);
    const telegram = bot.getIn(["channel", "type"]) === "telegram";
    const telegramMenu =
      bot.getIn(["channel", "menu"]) === "complete" ? "complete" : "essential";
    const heading = creating
      ? `New bot\n1 - Name       ${name() ?? "Required"}`
      : `Bot · ${name()}`;
    console.log(`\n${heading}
${harnessChoice} - Harness    ${accountLabel(bot, catalog)}
${gatewayKey} - Gateway    ${gatewayLabel()}
${mcpKey} - MCP        ${count ? `${count} server${count === 1 ? "" : "s"}` : "None"}
${teamKey} - Team       ${tags || "None"}
${handoffKey} - Handoff TTL ${bot.get("handoff_ttl_hours") ?? DEFAULT_HANDOFF_TTL_HOURS} h
${reviewKey} - Model review ${reviewer === "off" ? "Off" : validMemoryReview(reviewer) ? reviewer : "Auto"}
${skillsKey} - Skills     ${skills.enabled ? "On" : "Off"} · ${skills.catalog.length} in catalog${telegram ? `\n${telegramMenuKey} - Telegram menu ${telegramMenu}` : ""}
${SECTION_END}`);
    warnPiHttp(bot, servers);
    const key = (await io.ask("Choice")).trim();
    const action = sectionAction(key);
    if (action === "back") return "back";
    if (creating && key === "1") await askName();
    else if (key === harnessChoice) {
      let result;
      try {
        result = await chooseHarness(io, doc, bot, catalog, {
          creating,
          defaults,
          dataDir: status.dataDir,
          botName: ctx.saved?.name,
          initial,
        });
      } catch {
        console.log("Invalid ACP command or arguments.");
      }
      if (result === "changed") draft.explicitChoices = false;
      if (result) await chooseOptions();
    } else if (key === gatewayKey)
      await gateway(
        io,
        doc,
        bot,
        pending,
        status.dataDir,
        gatewayGuard,
        creating,
        draft,
      );
    else if (telegram && key === telegramMenuKey) {
      const menu = (
        await io.ask(
          `Telegram command list: essential (only /menu) or complete (all menu commands); Enter keeps ${telegramMenu}`,
        )
      )
        .trim()
        .toLowerCase();
      if (menu === "essential" || menu === "complete")
        bot.setIn(["channel", "menu"], menu);
      else if (menu && sectionAction(menu) !== "back")
        console.log("Choose essential or complete.");
    } else if (key === mcpKey)
      await mcpMenu(
        io,
        bot,
        pending,
        { dataDir: status.dataDir, privateHosts: status.mcpPrivateHosts },
        name(),
      );
    else if (key === teamKey) {
      const value = (
        await io.ask(
          "Team tags, comma-separated (e.g. research, support; - clears; Enter keeps current)",
        )
      ).trim();
      if (value === "-") {
        bot.delete("teams");
        if (!bot.getIn(["channel", "type"]))
          console.log(
            "Team tags cleared. Choose a gateway or add a Team tag before saving.",
          );
      } else if (value) {
        const next = teamTags(value.split(","));
        if (next.length) bot.set("teams", doc.createNode(next));
        else bot.delete("teams");
      }
    } else if (key === handoffKey) {
      const value = (
        await io.ask(
          `Handoff TTL in hours (positive whole number; default resets to ${DEFAULT_HANDOFF_TTL_HOURS}; Enter keeps current)`,
        )
      ).trim();
      if (value.toLowerCase() === "default") bot.delete("handoff_ttl_hours");
      else if (/^\d+$/.test(value) && validHandoffTtl(Number(value)))
        bot.set("handoff_ttl_hours", Number(value));
      else if (value) console.log("Invalid handoff TTL.");
    } else if (key === reviewKey) {
      const value = (
        await io.ask(
          "Model review: enter auto, off or the absolute path to a trusted installed codex, claude or pi CLI. Bare names are not looked up on PATH; use command -v pi (or codex/claude) to find its path. Enter keeps current",
        )
      ).trim();
      if (!value) continue;
      const mode = value.toLowerCase();
      const selection = mode === "off" ? mode : value;
      if (mode === "auto") bot.delete("memory_review");
      else if (validMemoryReview(selection))
        bot.set("memory_review", selection);
      else {
        console.log(
          "Enter auto, off or an absolute path ending in codex, claude or pi. Bare names are not looked up on PATH.",
        );
        continue;
      }
      const config = preview();
      const configured = config.bots[index];
      let env: Record<string, string>;
      try {
        env = agentEnv(configured, config.bots, options.env);
      } catch {
        console.log(
          "Model review cannot be checked until the harness profile is valid.",
        );
        continue;
      }
      const review = resolveMemoryHarness(configured, env);
      console.log(
        review.run
          ? "Model review configured (login not checked)."
          : "Model review off: " + review.reason,
      );
    } else if (key === skillsKey)
      await editSkills(io, doc, bot, skillsRoot(status.dataDir));
    else if (action === "save") {
      const hasChannel = !!bot.getIn(["channel", "type"]);
      const rawTeams = bot.get("teams");
      const hasTeams = isSeq(rawTeams) && rawTeams.items.length > 0;
      if (
        !name() ||
        !bot.getIn(["agent", "command"]) ||
        (!hasChannel && !hasTeams)
      ) {
        console.log(
          "Choose a name, harness, and either a gateway or at least one Team tag before saving.",
        );
        continue;
      }
      const config = preview();
      if (config.errors[index].length) {
        console.log(config.errors[index].join("\n"));
        continue;
      }
      if (creating)
        try {
          requireFresh(config.bots[index], status.dataDir);
        } catch (error) {
          console.log(error instanceof Error ? error.message : String(error));
          continue;
        }
      return "save";
    } else if (key) console.log("Invalid choice.");
  }
}
