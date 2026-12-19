import { createHash, randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import type { ChannelId } from "../channels/channel.js";
import {
  catalogLocations,
  localSkillDirectory,
  MAX_SKILLS,
  promotedRoots,
  type SkillsConfig,
} from "../skills.js";

type Scope = "private" | "shared";
type Procedure = {
  revision: number;
  trigger: string;
  steps: string[];
};
const TTL = 5 * 60_000;
const USAGE =
  "Find the procedure's source #ID in /memory, then use /skill promote #ID private|shared.";

export function scopedSkills(
  config: SkillsConfig | undefined,
  bot: string,
  owner?: { channel: ChannelId; chatId: string },
) {
  if (!config) return;
  return {
    ...config,
    promoted: {
      bot,
      owner: owner
        ? createHash("sha256")
            .update(JSON.stringify([owner.channel, owner.chatId]))
            .digest("hex")
        : undefined,
    },
  };
}

function skillFile(
  bot: string,
  source: number,
  scope: Scope,
  procedure: Procedure,
) {
  const name = `procedure-${source}`;
  const header = stringify({
    name,
    description: `Learned procedure: ${procedure.trigger.replace(/\s+/gu, " ")}`,
    metadata: {
      "fio-source": `#${source}`,
      "fio-bot": bot,
      "fio-scope": scope,
    },
  });
  const steps = procedure.steps.map(
    (step, i) =>
      `${i + 1}. ${step.replaceAll("\r\n", "\n").replaceAll("\n", "\n   ")}`,
  );
  return `---\n${header}---\n\n${steps.join("\n")}\n`;
}

function missing(path: string) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function writeSkill(
  config: SkillsConfig,
  parts: string[],
  name: string,
  file: string,
) {
  if (missing(config.root)) mkdirSync(config.root, { mode: 0o700 });
  let root = localSkillDirectory(config.root, []);
  for (const [index, part] of parts.entries()) {
    const dir = join(root, part);
    if (missing(dir)) mkdirSync(dir, { mode: 0o700 });
    root = localSkillDirectory(config.root, parts.slice(0, index + 1));
  }
  const dir = join(root, name);
  mkdirSync(dir, { mode: 0o700 });
  const draft = join(dir, ".draft");
  try {
    writeFileSync(draft, file, { flag: "wx", mode: 0o600 });
    linkSync(draft, join(dir, "SKILL.md"));
  } catch (error) {
    if (!missing(draft)) unlinkSync(draft);
    rmdirSync(dir);
    throw error;
  }
  unlinkSync(draft);
}

type Preview = {
  token: string;
  source: number;
  scope: Scope;
  revision: number;
  file: string;
  owner: string;
  expires: number;
};

export class SkillPromotion {
  private pending?: Preview;

  clear() {
    this.pending = undefined;
  }

  command(
    config: SkillsConfig,
    args: string,
    now: number,
    lookup: (source: number) => Procedure | undefined,
  ) {
    const { bot, owner } = config.promoted ?? {};
    if (!config.enabled || !config.procedurePromotion || !bot || !owner)
      return "Procedure promotion is disabled for this bot. Enable Skills and procedure promotion in fio setup.";
    const words = args.split(/\s+/u);
    try {
      if (words[0] === "confirm") {
        const saved = this.pending;
        if (!saved || saved.owner !== owner || saved.expires <= now)
          return "No valid promotion preview. " + USAGE;
        if (words.length !== 2 || words[1] !== saved.token)
          return "Confirmation does not match the pending promotion preview.";
        this.clear();
        const procedure = lookup(saved.source);
        if (
          !procedure ||
          procedure.revision !== saved.revision ||
          skillFile(bot, saved.source, saved.scope, procedure) !== saved.file
        )
          return (
            "The active procedure changed or is no longer available. " + USAGE
          );
        const { parts, name, problem } = this.destination(
          config,
          saved.source,
          saved.scope,
        );
        if (problem) return problem;
        writeSkill(config, parts, name, saved.file);
        return `Promoted ${name} (${saved.scope === "private" ? "private to this chat" : "shared on this bot"}). Use /skill ${name} to read it.`;
      }
      this.clear();
      if (words[0] === "cancel" && words.length === 1)
        return "Promotion cancelled. Nothing was written.";
      const source = Number(/^#?([1-9]\d*)$/.exec(words[0] ?? "")?.[1]);
      const scope = words[1];
      if (
        words.length !== 2 ||
        !Number.isSafeInteger(source) ||
        (scope !== "private" && scope !== "shared")
      )
        return USAGE;
      const procedure = lookup(source);
      if (!procedure)
        return "No active learned procedure with that source in this chat.";
      const { name, problem } = this.destination(config, source, scope);
      if (problem) return problem;
      const file = skillFile(bot, source, scope, procedure);
      const token = randomBytes(8).toString("hex");
      this.pending = {
        token,
        source,
        scope,
        revision: procedure.revision,
        file,
        owner,
        expires: now + TTL,
      };
      const diff = file
        .trimEnd()
        .split("\n")
        .map((line) => "+" + line)
        .join("\n");
      return [
        `Preview only — learned procedure #${source} → ${name}/SKILL.md`,
        scope === "private"
          ? "Private: only this bot's owner in this chat. Not available to other chats, scheduled tasks or team tasks."
          : "Shared on this bot: available to its other chats, scheduled tasks and tasks delegated to it by teammates. Not installed on other bots.",
        "",
        "```diff",
        "--- /dev/null",
        `+++ ${name}/SKILL.md`,
        diff,
        "```",
        "",
        `To write exactly this file, send /skill promote confirm ${token} within 5 minutes. To discard, send /skill promote cancel.`,
      ].join("\n");
    } catch {
      return "Could not promote the procedure. Check the local skills directory and permissions.";
    }
  }

  private destination(config: SkillsConfig, source: number, scope: Scope) {
    const roots = promotedRoots(config);
    const parts = roots[scope === "private" ? 1 : 0]!;
    const name = `procedure-${source}`;
    const exists =
      config.catalog.includes(name) ||
      roots.some((root) => !missing(join(config.root, ...root, name)));
    const locations = catalogLocations(config);
    const count = new Set([...config.catalog, ...locations.keys()]).size;
    const problem = exists
      ? "A skill with this name already exists. Promotion never overwrites skills."
      : count >= MAX_SKILLS
        ? `This catalog already has ${MAX_SKILLS} skills. Remove a skill first.`
        : undefined;
    return { parts, name, problem };
  }
}
