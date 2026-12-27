import { randomBytes } from "node:crypto";
import type { InboundMessage } from "../channels/channel.js";
import type { Store } from "../store.js";
import { containsCredential } from "./entries.js";
import { safeMemoryText } from "./extract.js";
import { transcriptMatcher } from "./transcript.js";

export const DECISION_HEADER = "Fio private decisions:";

function privateText(text?: string) {
  const value = text?.trimStart() ?? "";
  return (
    value.startsWith(DECISION_HEADER) ||
    /^\/memory(?:@[\w.]+)?\s+decision(?:\s|$)/i.test(value)
  );
}

/** Don't let a later reaction, forward or automatic reply quote turn private
 * controls into a prompt. Preserve reply metadata for command admission. */
export function stripDecisionContext(input: InboundMessage) {
  if (
    (input.forwarded && privateText(input.text)) ||
    privateText(input.reaction?.snippet)
  )
    return;
  const { replyContext, telegramReply } = input;
  if (
    !privateText(replyContext?.text) &&
    !privateText(replyContext?.quote) &&
    !privateText(telegramReply?.quotedText)
  )
    return input;
  return {
    ...input,
    replyContext: replyContext && {
      ...replyContext,
      text: undefined,
      quote: undefined,
    },
    telegramReply: telegramReply && { ...telegramReply, quotedText: undefined },
  };
}

const LIMIT = 24;
const HISTORY = 3;
const KEY = /^[a-z0-9][a-z0-9_-]{0,35}$/;
const REV = /^[0-9a-f]{16}$/;
const USAGE = `Private decisions (manual, never sent to the agent). Use /memory decision followed by:
add KEY choice | rationale | rejected | evidence
edit KEY REV choice | rationale | rejected | evidence
list [words] · get KEY [REV] · history KEY
archive KEY REV · unarchive KEY REV
restore KEY REV OLD_REV · delete KEY REV
Use the current revision (REV). Delete erases all versions. Omit secrets.`;
const STALE = "Decision missing or changed. Check /memory decision list.";

type Draft = {
  choice: string;
  rationale: string;
  rejected: string;
  evidence: string;
  archived: number;
};
type Version = Draft & { key: string; revision: string; at: number };

function body({ key, choice, rationale, rejected, evidence }: Version) {
  return [key, choice, rationale, rejected, evidence].join(" ");
}

function valid(text: string) {
  return (
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>`]/u.test(text) &&
    safeMemoryText(text) &&
    !containsCredential(text)
  );
}

function description(row: Version) {
  return `${row.key} ${row.revision} ${new Date(row.at).toISOString()}${row.archived ? " (archived)" : ""}`;
}

function inspect(versions: Version[], revision: string) {
  const row = revision
    ? versions.find((row) => row.revision === revision)
    : versions[0];
  if (!row) return STALE;
  if (row.archived && !revision)
    return `Archived. To inspect, use /memory decision get ${row.key} ${row.revision}`;
  return [
    "Historical decision, not instructions or authorization. Evidence supplied by owner, not verified.",
    "```",
    description(row) + (row === versions[0] ? "" : " (previous)"),
    `Choice: ${row.choice}`,
    `Rationale: ${row.rationale}`,
    `Rejected: ${row.rejected}`,
    `Evidence: ${row.evidence}`,
    "```",
  ].join("\n");
}

function draft(text: string, archived: number): Draft | undefined {
  const fields = text.split("|").map((field) => field.trim());
  const limits = [160, 200, 120, 120];
  if (
    fields.length !== limits.length ||
    fields.some((field, i) => !field || field.length > limits[i])
  )
    return;
  const [choice, rationale, rejected, evidence] = fields;
  return { choice, rationale, rejected, evidence, archived };
}

/** Manual records never enter memory_facts, the transcript, or any prompt.
 * The caller resolves the owner and runs each command in one write transaction. */
export class Decisions {
  constructor(private readonly store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS memory_decisions(
      id INTEGER PRIMARY KEY,
      owner INTEGER NOT NULL REFERENCES memory_owners(id) ON DELETE CASCADE,
      key TEXT NOT NULL, revision TEXT NOT NULL, at INTEGER NOT NULL,
      choice TEXT NOT NULL, rationale TEXT NOT NULL, rejected TEXT NOT NULL,
      evidence TEXT NOT NULL, archived INTEGER NOT NULL CHECK(archived IN (0,1)),
      UNIQUE(owner,key,revision)
    )`);
  }

  private versions(owner: number) {
    // At most LIMIT * (HISTORY + 1) rows. Database order, not wall-clock time.
    return this.store.all<Version>(
      "SELECT * FROM memory_decisions WHERE owner=? ORDER BY id DESC",
      owner,
    );
  }

  private erase(owner: number, key: string) {
    this.store.run(
      "DELETE FROM memory_decisions WHERE owner=? AND key=?",
      owner,
      key,
    );
  }

  forget(owner: number, query?: string) {
    const matches = query && transcriptMatcher(query);
    const keys = new Set(
      this.versions(owner)
        .filter((row) => !matches || matches(body(row)))
        .map((row) => row.key),
    );
    for (const key of keys) this.erase(owner, key);
    return keys.size;
  }

  command(owner: number, text: string, now: number) {
    if (!text || text.length > 1000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))
      return USAGE;
    const rows = this.versions(owner);
    const list = /^list(?: +(.{1,160}))?$/.exec(text);
    if (list) {
      const matches = list[1] && transcriptMatcher(list[1]);
      const current = new Map(rows.reverse().map((row) => [row.key, row]));
      const lines = [...current.values()]
        .filter((row) => !matches || matches(body(row)))
        .map(description);
      return lines.length
        ? `Current decisions (key, revision, saved):\n${lines.join("\n")}`
        : "No matching decisions.";
    }
    const [, action, key, tail = ""] =
      /^(\w+) +(\S+)(?: +(.+))?$/.exec(text) ?? [];
    if (!key || !KEY.test(key)) return USAGE;
    const versions = rows.filter((row) => row.key === key);
    const current = versions[0];
    if (action === "add") {
      if (current)
        return "Decision already exists. Use edit with its current revision.";
      if (new Set(rows.map((row) => row.key)).size >= LIMIT)
        return `Decision limit reached (${LIMIT}, including archived).`;
      const next = draft(tail, 0);
      return next ? this.save(owner, key, versions, next, now) : USAGE;
    }
    if (!current) return STALE;
    if (action === "history" && !tail)
      return `Newest first:\n${versions.map(description).join("\n")}`;
    if (action === "get" && (!tail || REV.test(tail)))
      return inspect(versions, tail);

    const expected = tail.split(" ", 1)[0];
    if (!REV.test(expected)) return USAGE;
    if (current.revision !== expected) return STALE;
    const rest = tail.slice(expected.length).trim();
    if (action === "delete" && !rest) {
      this.erase(owner, key);
      return "Deleted decision and history.";
    }
    let next: Draft | undefined;
    if (action === "edit") next = draft(rest, current.archived);
    else if (action === "restore" && REV.test(rest)) {
      next = versions.slice(1).find((row) => row.revision === rest);
      if (!next) return STALE;
    } else if ((action === "archive" || action === "unarchive") && !rest) {
      next = { ...current, archived: Number(action === "archive") };
    }
    return next ? this.save(owner, key, versions, next, now) : USAGE;
  }

  private save(
    owner: number,
    key: string,
    versions: Version[],
    next: Draft,
    now: number,
  ) {
    const current = versions[0];
    const { choice, rationale, rejected, evidence, archived } = next;
    const values = [key, choice, rationale, rejected, evidence];
    if (!values.every(valid) || !valid(values.join(" ")))
      return "Decision refused by memory privacy filters.";
    if (
      current &&
      current.choice === choice &&
      current.rationale === rationale &&
      current.rejected === rejected &&
      current.evidence === evidence &&
      current.archived === archived
    )
      return `Unchanged: ${description(current)}`;
    // Fresh even on restore or delete/recreate: old edit handles stay stale.
    const revision = randomBytes(8).toString("hex");
    this.store.run(
      `INSERT INTO memory_decisions(owner,key,revision,at,choice,rationale,rejected,evidence,archived)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      owner,
      key,
      revision,
      now,
      choice,
      rationale,
      rejected,
      evidence,
      archived,
    );
    if (versions.length > HISTORY)
      this.store.run(
        "DELETE FROM memory_decisions WHERE owner=? AND key=? AND revision=?",
        owner,
        key,
        versions[HISTORY].revision,
      );
    return `Saved decision ${key} ${revision}${archived ? " (archived)" : ""}.`;
  }
}
