import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseDocument } from "yaml";

export interface SkillsConfig {
  enabled: boolean;
  root: string;
  catalog: string[];
  procedurePromotion?: boolean;
  promoted?: { bot: string; owner?: string };
}

export const MAX_SKILLS = 32;
const HEADER_BYTES = 16 * 1024;
const SKILL_BYTES = 32 * 1024;
const FRONTMATTER =
  /^(?:\xef\xbb\xbf)?---[ \t]*\r?\n([^]*?)^---[ \t]*(?:\r?\n|$)/m;

export function validSkillName(name: string) {
  return name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

export function skillsRoot(dataDir: string) {
  return join(dataDir, "skills");
}

export function promotedRoots(config: SkillsConfig) {
  const scope = config.promoted;
  if (!scope || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(scope.bot)) return [];
  const base = [".promoted", scope.bot];
  return [
    [...base, "shared"],
    ...(scope.owner && /^[a-f0-9]{64}$/.test(scope.owner)
      ? [[...base, "private", scope.owner]]
      : []),
  ];
}

export function localSkillDirectory(root: string, parts: string[]) {
  if (!lstatSync(root).isDirectory())
    invalid("Use a local skills directory, not a link.");
  let dir = realpathSync(root);
  for (const part of parts) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir)
      invalid("Use a local skills directory, not a link.");
  }
  return dir;
}

class SkillError extends Error {}

function invalid(message: string): never {
  throw new SkillError(message);
}

function decode(bytes: Buffer) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
      invalid("SKILL.md contains control characters.");
    return text;
  } catch (error) {
    if (error instanceof SkillError) throw error;
    return invalid("Save SKILL.md as UTF-8.");
  }
}

function map(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function prerequisites(
  metadata: unknown,
  key: string,
  pattern: RegExp,
): string[] {
  const value = map(metadata) ? metadata[key] : undefined;
  if (value === undefined) return [];
  if (typeof value !== "string")
    invalid(`Use a space-separated string for metadata.${key}.`);
  const entries = value.trim().split(/\s+/).filter(Boolean);
  if (!entries.every((name) => pattern.test(name)))
    invalid(`Use only names in metadata.${key}, not paths or values.`);
  return [...new Set(entries)];
}

function frontmatter(fd: number) {
  const bytes = Buffer.alloc(HEADER_BYTES);
  let size = 0;
  while (size < bytes.length) {
    const count = readSync(
      fd,
      bytes,
      size,
      Math.min(512, bytes.length - size),
      size,
    );
    size += count;
    const header = bytes.toString("latin1", 0, size);
    const match = FRONTMATTER.exec(header);
    if (match?.index === 0 && (match[0].endsWith("\n") || count === 0)) {
      let data: unknown;
      try {
        const start = header.indexOf("\n") + 1;
        const yaml = decode(bytes.subarray(start, start + match[1].length));
        const doc = parseDocument(yaml, { schema: "core" });
        if (!doc.errors.length && !doc.warnings.length)
          data = doc.toJS({ maxAliasCount: 0 });
      } catch {
        // Never include frontmatter content in diagnostics.
      }
      if (!map(data)) invalid("Fix the YAML frontmatter map in SKILL.md.");
      const { name, description, metadata } = data;
      if (typeof name !== "string" || !validSkillName(name))
        invalid(
          "Set frontmatter name to 1–64 lowercase letters, digits or single hyphens, starting and ending with a letter or digit.",
        );
      if (
        typeof description !== "string" ||
        !description.trim() ||
        [...description].length > 1024
      )
        invalid(
          "Set frontmatter description to a nonempty string of at most 1024 characters.",
        );
      const summary = description.trim().replace(/\s+/g, " ");
      if (/\p{Cc}/u.test(summary))
        invalid("Remove control characters from the frontmatter description.");
      return {
        name,
        description: summary,
        requiredBins: prerequisites(
          metadata,
          "requires-bins",
          /^[a-z0-9_][a-z0-9_.+-]{0,127}$/i,
        ),
        requiredEnv: prerequisites(
          metadata,
          "requires-env",
          /^[A-Z_][A-Z0-9_]{0,127}$/,
        ),
        offset: match[0].length,
      };
    }
    if (count === 0) break;
  }
  return invalid(
    "Add YAML frontmatter delimited by --- at the top of SKILL.md (within 16 KiB).",
  );
}

function openSkill(root: string, name: string, includeBody: boolean) {
  if (!validSkillName(name)) invalid("Use an Agent Skills directory name.");
  if (!lstatSync(root).isDirectory())
    invalid("Use a local skills directory, not a link.");
  const base = realpathSync(root);
  const dir = join(base, name);
  if (!lstatSync(dir).isDirectory())
    invalid("Use a skill directory, not a link.");
  const file = join(dir, "SKILL.md");
  if (!lstatSync(file).isFile())
    invalid("Use a regular SKILL.md file, not a link.");
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(fd);
    const named = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.ino !== named.ino ||
      stat.dev !== named.dev ||
      realpathSync(file) !== file
    )
      invalid("Use a regular SKILL.md file inside the skill directory.");
    if (stat.size > SKILL_BYTES) invalid("Keep SKILL.md within 32 KiB.");
    const { offset, ...header } = frontmatter(fd);
    if (header.name !== name)
      invalid("Make the frontmatter name match the skill directory name.");
    if (!includeBody) return { ...header, body: "" };
    const bytes = Buffer.alloc(SKILL_BYTES + 1 - offset);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(
        fd,
        bytes,
        size,
        bytes.length - size,
        offset + size,
      );
      if (!count) break;
      size += count;
    }
    if (size === bytes.length) invalid("Keep SKILL.md within 32 KiB.");
    return { ...header, body: decode(bytes.subarray(0, size)) };
  } finally {
    closeSync(fd);
  }
}

function problem(error: unknown) {
  if (error instanceof SkillError) return error.message;
  if ((error as NodeJS.ErrnoException).code === "ENOENT")
    return "Install this skill as <data_dir>/skills/<name>/SKILL.md.";
  return "Check that the skill directory and SKILL.md are readable local files.";
}

function executable(name: string, env: NodeJS.ProcessEnv, cwd: string) {
  if (env.PATH === undefined) return false;
  return env.PATH.split(delimiter).some((dir) => {
    try {
      const file = resolve(cwd, dir, name);
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function inspectSkill(
  root: string,
  name: string,
  runtime?: { env: NodeJS.ProcessEnv; cwd: string },
) {
  try {
    const header = openSkill(root, name, false);
    const issues: string[] = [];
    if (runtime) {
      const { env, cwd } = runtime;
      for (const bin of header.requiredBins)
        if (!executable(bin, env, cwd))
          issues.push(`Make executable ${bin} available on the bot's PATH.`);
      for (const key of header.requiredEnv)
        if (!Object.hasOwn(env, key) || !env[key]?.trim())
          issues.push(`Set ${key} in the bot's environment.`);
    }
    return {
      entry: { name: header.name, description: header.description },
      issues,
    };
  } catch (error) {
    return { issues: [problem(error)] };
  }
}

export function catalogLocations(config: SkillsConfig) {
  const locations = new Map<string, string>();
  const reserved = new Set(config.catalog);
  for (const name of reserved)
    if (config.catalog.indexOf(name) === config.catalog.lastIndexOf(name))
      locations.set(name, config.root);
  for (const parts of promotedRoots(config)) {
    let root: string;
    let names: string[];
    try {
      root = localSkillDirectory(config.root, parts);
      names = readdirSync(root, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && /^procedure-[1-9]\d*$/.test(entry.name),
        )
        .map((entry) => entry.name)
        .sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (reserved.size >= MAX_SKILLS) break;
      if (reserved.has(name)) continue;
      reserved.add(name);
      locations.set(name, root);
    }
  }
  return locations;
}

export function skillIndex(config?: SkillsConfig) {
  if (!config?.enabled) return [];
  return [...catalogLocations(config)].flatMap(([name, root]) => {
    const { entry } = inspectSkill(root, name);
    return entry ? [entry] : [];
  });
}

export function readSkill(config: SkillsConfig | undefined, name: string) {
  if (!config?.enabled) invalid("Skills are disabled for this bot.");
  if (!validSkillName(name)) invalid("Usage: /skill <name>");
  const root = catalogLocations(config).get(name);
  if (!root)
    invalid(
      "Skill not available in this bot's catalog. Use /skill to list skills.",
    );
  try {
    const { body } = openSkill(root, name, true);
    return body;
  } catch (error) {
    return invalid(problem(error));
  }
}

export function skillReadiness(
  config: SkillsConfig,
  env: NodeJS.ProcessEnv,
  cwd: string,
) {
  return {
    enabled: config.enabled,
    entries: [...new Set(config.catalog)].map((name) => {
      const { issues } = inspectSkill(config.root, name, { env, cwd });
      if (config.catalog.indexOf(name) !== config.catalog.lastIndexOf(name))
        issues.push("Remove duplicate catalog entries in fio setup.");
      return {
        name: validSkillName(name) ? name : null,
        ready: !issues.length,
        issues,
      };
    }),
  };
}
