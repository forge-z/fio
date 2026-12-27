import { hash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { configPath, loadConfig } from "../config.js";
import { stages, type Board, type Command } from "./contract.js";
import {
  blank,
  change,
  closed,
  contactsCSV,
  draftOf,
  metrics,
} from "./core.js";

const usage =
  "fio crm --bot <name> [show|contacts|preview|apply] [--confirm <digest>] [--config <file>]";
function requireInput(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid CRM input. See docs/crm.md.");
}
function command(body: string, current: Board): Command {
  let x;
  try {
    x = JSON.parse(body);
  } catch {
    throw Error("Expected one JSON change on stdin.");
  }
  requireInput(
    x &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      Number.isSafeInteger(x.revision) &&
      x.revision >= 0,
  );
  const only = (...keys: string[]) =>
    requireInput(
      Object.keys(x).every((k) => ["action", "revision", ...keys].includes(k)),
    );
  if (x.action === "import") {
    only("csv");
    requireInput(typeof x.csv === "string");
    return x;
  }
  requireInput(x.id === undefined || typeof x.id === "string");
  if (x.action === "delete") {
    only("id");
    requireInput(x.id);
    return x;
  }
  only("id", "draft", "note");
  requireInput(
    x.action === "save" &&
      x.draft &&
      typeof x.draft === "object" &&
      !Array.isArray(x.draft) &&
      (x.note === undefined || typeof x.note === "string"),
  );
  const existing = current.entries.find((e) => e.id === x.id);
  const kind = existing?.kind ?? x.draft.kind;
  requireInput(["Company", "Contact", "Deal"].includes(kind));
  const fields = [
    "name",
    "kind",
    ...(kind === "Company"
      ? []
      : kind === "Contact"
        ? ["company", "email", "phone"]
        : ["company", "contact", "stage", "amount", "next", "due"]),
  ];
  requireInput(
    Object.entries(x.draft).every(
      ([k, v]) => fields.includes(k) && typeof v === "string",
    ),
  );
  const draft = { ...(existing ? draftOf(existing) : blank(kind)), ...x.draft };
  requireInput(draft.kind === kind && stages.includes(draft.stage));
  return { ...x, draft };
}
export function boardRequest(
  dataDir: string,
  bot: string,
  action: string,
  body = "",
  confirm?: string,
) {
  requireInput(
    ["show", "contacts", "preview", "apply"].includes(action) &&
      Boolean(bot) &&
      (action === "apply") === (confirm !== undefined),
  );
  const root = resolve(dataDir, "crm");
  mkdirSync(root, { mode: 0o700, recursive: true });
  const dir = lstatSync(root);
  if (
    !dir.isDirectory() ||
    realpathSync(root) !== root ||
    dir.uid !== process.getuid?.() ||
    dir.mode & 0o077
  )
    throw Error("Use a private, owner-only CRM directory.");
  const file = join(root, "boards.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid))
      throw Error("Unsafe CRM file.");
  }
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS boards(bot TEXT PRIMARY KEY, data TEXT NOT NULL); BEGIN IMMEDIATE",
    );
    const row = db.prepare("SELECT data FROM boards WHERE bot=?").get(bot);
    const current: Board = row
      ? JSON.parse(String(row.data))
      : { revision: 0, entries: [] };
    const today = new Date().toISOString().slice(0, 10);
    if (action === "show")
      return (
        JSON.stringify(
          {
            bot,
            dayUTC: today,
            revision: current.revision,
            metrics: metrics(current.entries, today),
            pipeline: Object.fromEntries(
              stages.map((stage) => [
                stage,
                current.entries
                  .filter((e) => e.kind === "Deal" && e.stage === stage)
                  .map((e) => e.id),
              ]),
            ),
            due: current.entries
              .filter(
                (e) =>
                  e.kind === "Deal" && !closed(e) && e.due && e.due <= today,
              )
              .map((e) => e.id),
            entries: current.entries,
          },
          null,
          2,
        ) + "\n"
      );
    if (action === "contacts") return contactsCSV(current.entries);
    const input = command(body, current);
    const token = hash(
      "sha256",
      JSON.stringify(["crm-v1", root, bot, current, body]),
    );
    const { board, message } = change(
      current,
      input,
      randomUUID,
      new Date().toISOString(),
    );
    if (message) throw Error(message);
    if (action === "preview")
      return (
        JSON.stringify(
          {
            bot,
            action: input.action,
            note: input.note,
            from: current.revision,
            before: current.entries.find((e) => e.id === input.id),
            after: board.entries
              .filter((e) => !current.entries.includes(e))
              .map(draftOf),
            confirm: token,
          },
          null,
          2,
        ) + "\n"
      );
    if (confirm !== token) throw Error("Review changed. Preview again.");
    db.prepare(
      "INSERT INTO boards VALUES (?,?) ON CONFLICT(bot) DO UPDATE SET data=excluded.data",
    ).run(bot, JSON.stringify(board));
    db.exec("COMMIT");
    return (
      JSON.stringify({
        bot,
        revision: board.revision,
        count: board.entries.length,
      }) + "\n"
    );
  } finally {
    db.close();
  }
}
export async function crmCLI(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const str = { type: "string" } as const;
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: { bot: str, config: str, confirm: str },
  });
  const action = positionals[0] ?? "show";
  if (
    positionals.length > 1 ||
    tokens.length !== positionals.length + Object.keys(values).length ||
    !values.bot ||
    !["show", "contacts", "preview", "apply"].includes(action)
  )
    throw Error(usage);
  const cfg = loadConfig(
    configPath(
      values.config !== undefined ? ["--config", values.config] : [],
      process.env,
      process.cwd(),
    ),
  );
  const bot = cfg.bots.find((b) => b.name === values.bot);
  if (!bot) throw Error("Unknown bot.");
  let body = "";
  if (action === "preview" || action === "apply") {
    if (process.stdin.isTTY) throw Error("Pipe a JSON change on stdin.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 131072) throw Error("Input exceeds 128 KiB.");
      chunks.push(chunk);
    }
    body = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  }
  process.stdout.write(
    boardRequest(cfg.dataDir, bot.name, action, body, values.confirm),
  );
}
