import { parseArgs } from "node:util";
import { parseDocument, stringify } from "yaml";
import { configPath } from "../config.js";
import { validSkillName } from "../skills.js";
import { withLibrary } from "./draft-library.js";
import {
  DraftError,
  draftDiff,
  draftFrom,
  reviewText,
  suggest,
  testTriggers,
  words,
} from "./draft.js";

const usage = `Usage: fio skill-drafts suggest < examples.txt   One request per line; prints an unsaved YAML template.
       fio skill-drafts --bot <bot> [--config fio.yaml] <command>
  list [query]                         Search names, descriptions and triggers.
  show <name> [revision]               Print editable YAML. Keep revision for edits.
  check < draft.yaml                   Preview changes and duplicates.
  save < draft.yaml                    Save a new draft or an edit.
  test <name> < tests.txt              Lines: + should match, - should not match.
  history <name>                       List saved revisions, newest first.
  diff <name> <from> [to]              Compare to another revision (default latest).
  restore <name> <old> --current <rev> Append a copy of an earlier revision.
  remove <name> --current <rev>        Delete this draft and its history.
  export <name> <revision>             Print review text only. Never installs.
Draft YAML: name, description, triggers (list), body (Markdown). See docs/skill-drafts.md.`;

function options(args: string[]) {
  const str = { type: "string" } as const;
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: { bot: str, config: str, current: str },
    });
    if (
      parsed.tokens.length ===
      parsed.positionals.length + Object.keys(parsed.values).length
    )
      return parsed;
  } catch {
    /* Don't echo untrusted arguments. */
  }
  throw new DraftError(usage);
}

async function input(stdin: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > 65536) throw new DraftError("Keep input within 64 KiB.");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new DraftError("Use UTF-8 input.");
  }
}

function revision(text: string) {
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text)))
    throw new DraftError("Expected a positive revision number.");
  return Number(text);
}

function candidate(text: string) {
  let data: unknown;
  try {
    const doc = parseDocument(text, { logLevel: "silent" });
    if (!doc.errors.length && !doc.warnings.length)
      data = doc.toJS({ maxAliasCount: 0 });
  } catch {
    /* YAML diagnostics can include private draft text. */
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new DraftError("Expected one YAML draft map without aliases.");
  const { revision: expected, ...draft } = data as Record<string, unknown>;
  if (
    expected !== undefined &&
    (typeof expected !== "number" ||
      !Number.isSafeInteger(expected) ||
      expected < 1)
  )
    throw new DraftError("Keep revision as a positive integer.");
  return { expected, draft: draftFrom(draft) };
}

const yaml = (value: unknown) => stringify(value, { lineWidth: 0 });

export async function draftCommand(
  args: string[],
  stdin: AsyncIterable<Buffer>,
  env: NodeJS.ProcessEnv,
) {
  if (
    !args.length ||
    (args.length === 1 && ["-h", "--help", "help"].includes(args[0]))
  )
    return { output: usage + "\n", failed: false };
  if (args.length === 1 && args[0] === "suggest")
    return { output: yaml(suggest(await input(stdin))), failed: false };
  const { values, positionals } = options(args);
  const [action, name, from, to] = positionals;
  const counts = new Map([
    ["list", [1, 2]],
    ["check", [1]],
    ["save", [1]],
    ["show", [2, 3]],
    ["test", [2]],
    ["history", [2]],
    ["diff", [3, 4]],
    ["export", [3]],
    ["restore", [3]],
    ["remove", [2]],
  ]);
  if (
    !values.bot ||
    !counts.get(action)?.includes(positionals.length) ||
    (action !== "list" && name !== undefined && !validSkillName(name)) ||
    ["restore", "remove"].includes(action) !== (values.current !== undefined)
  )
    throw new DraftError(usage);
  const current =
    values.current === undefined ? undefined : revision(values.current);
  const target = from === undefined ? undefined : revision(from);
  const file = configPath(
    values.config === undefined ? [] : ["--config", values.config],
    env,
    process.cwd(),
  );
  const edit = ["check", "save"].includes(action)
    ? candidate(await input(stdin))
    : undefined;
  const tests = action === "test" ? await input(stdin) : "";
  const mode =
    action === "save" && edit?.expected === undefined
      ? "create"
      : ["save", "restore", "remove"].includes(action)
        ? "update"
        : "read";
  let failed = false;
  const output = withLibrary(
    file,
    values.bot,
    mode,
    (library) => {
      if (edit) {
        const { draft, expected } = edit;
        return yaml(
          action === "save"
            ? library.save(draft, expected)
            : library.check(draft, expected),
        );
      }
      if (action === "list") {
        const query = words(name ?? "");
        return yaml(
          library
            .heads()
            .filter((d) =>
              [d.name, d.description, ...d.triggers].some((v) =>
                words(v).includes(query),
              ),
            )
            .map(({ name, description, revision }) => ({
              name,
              description,
              revision,
            })),
        );
      }
      const selected = library.get(name, target);
      switch (action) {
        case "show":
          return yaml(selected);
        case "history":
          return yaml(library.history(name));
        case "diff":
          return (
            (draftDiff(
              selected,
              library.get(name, to === undefined ? undefined : revision(to)),
            ) || "No changes.") + "\n"
          );
        case "restore":
          return yaml(library.save(selected, current, target));
        case "remove":
          library.remove(name, current!);
          return `Removed ${name} and its history.\n`;
        case "export":
          return reviewText(selected);
        case "test": {
          const results = testTriggers(tests, name, library.heads());
          failed = results.some((r) => !r.pass);
          return yaml(results);
        }
        default:
          throw new DraftError(usage);
      }
    },
    env,
  );
  return { output, failed };
}

export async function skillDrafts(args: string[]) {
  try {
    const { output, failed } = await draftCommand(
      args,
      process.stdin,
      process.env,
    );
    process.stdout.write(output);
    if (failed) process.exitCode = 1;
  } catch (error) {
    if (error instanceof DraftError) throw error;
    throw new DraftError(
      "Cannot access skill drafts. Check the Fio config, local storage and permissions.",
    );
  }
}
