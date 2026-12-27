import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { configPath, parseConfig } from "../config.js";
import { WorkflowError, type Change } from "./board.js";
import { access, type Request } from "./store.js";
import type { WatchChange } from "./watch.js";

const usage = `Usage: fio workflows <action> --bot NAME [--config FILE] [--rev N]
Local owner records. No agent runs or permissions. Telegram notices off by default.
Read: brief (top 3 and watch) | status | due | review (includes private evidence)
Write with the current --rev (initially 0):
  start      stdin JSON: {"goal":"...","steps":["..."]} (optional: criterion and due)
  block | note           {"note":"..."}
  verify                 {"source":"...","finding":"..."}
  follow                 {"title":"...","due":"YYYY-MM-DDTHH:mmZ","lead":24}
  advance | pause | resume | cancel | dismiss | clear-review | clear
  snooze --id N | done --id N
  watch                  {"botId":123,"ownerId":456} (Telegram numeric IDs only)
  unwatch                stop the 24h count-only watch (max 3, 08–20 local)
Use UTC deadlines. See docs/workflows.md for limits and retention.`;

function invalid(): never {
  throw new WorkflowError(
    "Invalid workflow arguments. See fio workflows --help.",
  );
}

function line(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value)
  )
    throw new WorkflowError(
      `Expected non-empty single-line text (max ${max} characters).`,
    );
  return value.trim();
}

type Input = AsyncIterable<Buffer> & { isTTY?: boolean };

// Keep free text, especially findings, out of argv. Read before acquiring the lock.
async function body(
  stdin: Input,
  ...fields: string[]
): Promise<Record<string, unknown>> {
  if (stdin.isTTY)
    throw new WorkflowError(
      "Pipe one JSON object into this command. See fio workflows --help.",
    );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > 32768) throw new WorkflowError("Workflow input exceeds 32 KiB.");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      Object.keys(data).every((key) => fields.includes(key))
    )
      return data;
  } catch {
    // Parser errors may include the input.
  }
  throw new WorkflowError("Invalid workflow JSON. See fio workflows --help.");
}

async function mutation(
  stdin: Input,
  action: string,
  id?: string,
): Promise<Change | WatchChange> {
  if (action === "snooze" || action === "done") {
    if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
      invalid();
    return { action, id: Number(id) };
  }
  if (id !== undefined) invalid();
  switch (action) {
    case "start": {
      const { goal, steps, criterion, due } = await body(
        stdin,
        "goal",
        "steps",
        "criterion",
        "due",
      );
      if (!Array.isArray(steps) || !steps.length || steps.length > 20)
        throw new WorkflowError("Provide 1 to 20 ordered steps.");
      const plan = {
        goal: line(goal, 180),
        steps: steps.map((step) => line(step, 180)),
      };
      if (criterion === undefined && due === undefined)
        return { action, ...plan };
      return {
        action,
        ...plan,
        review: { criterion: line(criterion, 240), due: line(due, 24) },
      };
    }
    case "block":
    case "note":
      return { action, note: line((await body(stdin, "note")).note, 300) };
    case "verify": {
      const { source, finding } = await body(stdin, "source", "finding");
      return { action, source: line(source, 120), finding: line(finding, 240) };
    }
    case "follow": {
      const {
        title,
        due,
        lead = 24,
      } = await body(stdin, "title", "due", "lead");
      if (typeof lead !== "number" || ![0, 4, 24, 48].includes(lead))
        throw new WorkflowError("Lead time must be 0, 4, 24 or 48 hours.");
      return { action, title: line(title, 120), due: line(due, 24), lead };
    }
    case "watch": {
      const { botId, ownerId } = await body(stdin, "botId", "ownerId");
      if (typeof botId !== "number" || typeof ownerId !== "number") invalid();
      return { action, botId, ownerId };
    }
    case "unwatch":
    case "advance":
    case "pause":
    case "resume":
    case "cancel":
    case "dismiss":
    case "clear-review":
    case "clear":
      return { action };
    default:
      invalid();
  }
}

async function requestFor(
  stdin: Input,
  action: string,
  rev?: string,
  id?: string,
): Promise<Request> {
  if (
    action === "status" ||
    action === "review" ||
    action === "due" ||
    action === "brief"
  ) {
    if (rev !== undefined || id !== undefined) invalid();
    return action;
  }
  if (!rev || !/^(0|[1-9]\d*)$/.test(rev) || !Number.isSafeInteger(Number(rev)))
    throw new WorkflowError("Use --rev with the current revision from status.");
  return { revision: Number(rev), input: await mutation(stdin, action, id) };
}

function options(args: string[]) {
  const string = { type: "string" } as const;
  try {
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: { bot: string, config: string, rev: string, id: string },
    });
    if (
      tokens.length === Object.keys(values).length &&
      values.bot &&
      values.config?.trim() !== ""
    )
      return { ...values, bot: values.bot };
  } catch {
    // Do not echo command arguments.
  }
  invalid();
}

export async function workflowOutput(
  [action, ...args]: string[],
  env: NodeJS.ProcessEnv,
  stdin: Input,
) {
  if (!action || (action === "--help" && !args.length)) return usage;
  const { bot, config, rev, id } = options(args);
  const file = configPath(
    config === undefined ? [] : ["--config", config],
    env,
    process.cwd(),
  );
  try {
    const request = await requestFor(stdin, action, rev, id);
    const settings = parseConfig(readFileSync(file, "utf8"), {
      baseDir: dirname(file),
      configFile: file,
      env,
    });
    return JSON.stringify(access(settings, bot, request), null, 2);
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new Error(
      "Cannot access workflows. Check config and private storage.",
    );
  }
}

export async function workflows(args: string[]) {
  console.log(await workflowOutput(args, process.env, process.stdin));
}
