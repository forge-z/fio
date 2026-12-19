import { eligibleEvidence } from "./extract.js";
import { ReviewFailure } from "./reviewer.js";
import { type Store, transaction } from "../store.js";

export interface Evidence {
  id: number;
  text: string;
}

const BACKLOG = 24;
/** Static per-bot budget. Shared by every owner, so never reported as usage. */
export const DAILY_CALLS = 24;

export class SemanticQueue {
  private lastOwner?: number;
  private closed = false;
  private generation = 0;
  private active?: { owner: number; controller: AbortController };
  private timer?: NodeJS.Timeout;
  private reschedule = false;
  private readonly outcomes = new Map<number, string | null>();

  constructor(
    private readonly store: Store,
    private readonly bot: string,
    private readonly now: () => number,
    private run:
      ((prompt: string, signal: AbortSignal) => Promise<string>) | undefined,
    private readonly prepare: (
      owner: number,
      inputs: Evidence[],
    ) =>
      { prompt: string; apply: (output: string) => boolean | void } | undefined,
    private readonly warn: (line: string) => void,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_calls(bot TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(bot,at));
      CREATE TABLE IF NOT EXISTS semantic_inbox(
        id INTEGER PRIMARY KEY REFERENCES transcripts(id) ON DELETE CASCADE,
        owner INTEGER NOT NULL REFERENCES memory_owners(id),revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS semantic_work ON semantic_inbox(owner,id);`);
  }

  enqueue(owner: number, id: number) {
    if (this.closed || !this.run) return;
    this.store.run(
      "INSERT OR IGNORE INTO semantic_inbox SELECT ?,id,revision FROM memory_owners WHERE id=? AND bot=?",
      id,
      owner,
      this.bot,
    );
    // Bounded backlog per owner: the newest evidence wins.
    this.store.run(
      `DELETE FROM semantic_inbox WHERE owner=? AND id NOT IN (
        SELECT id FROM semantic_inbox WHERE owner=? ORDER BY id DESC LIMIT ${BACKLOG})`,
      owner,
      owner,
    );
  }

  get available() {
    return !this.closed && Boolean(this.run);
  }

  outcome(owner: number) {
    return this.outcomes.get(owner);
  }

  private recordOutcome(owner: number, error: ReviewFailure | null) {
    this.outcomes.delete(owner);
    this.outcomes.set(owner, error?.detail ?? null);
    if (this.outcomes.size > 100)
      this.outcomes.delete(this.outcomes.keys().next().value!);
    if (error) this.warn("Semantic memory batch skipped.");
  }

  schedule() {
    if (this.closed || !this.run || this.active || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.process().catch(() =>
        this.warn("Semantic memory batch skipped."),
      );
    }, 500).unref();
  }

  close() {
    this.closed = true;
    this.run = undefined;
    this.generation++;
    this.reschedule = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.abortActive();
  }

  setRunner(run?: (prompt: string, signal: AbortSignal) => Promise<string>) {
    this.run = run;
    this.generation++;
    this.outcomes.clear();
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.active) {
      this.reschedule = Boolean(run);
      this.abortActive();
      return;
    }
    if (run) this.schedule();
  }

  private abortActive() {
    try {
      this.active?.controller.abort();
    } catch {
      // Never let an abort listener throw across shutdown or a committed swap.
    }
  }

  invalidate(owner: number, keepRevision?: number) {
    this.outcomes.delete(owner);
    if (this.active?.owner === owner) this.abortActive();
    if (keepRevision !== undefined) {
      // The transcript deletion already cascaded to matching work. Carry
      // forward only jobs that were current before this selective deletion.
      this.store.run(
        "UPDATE semantic_inbox SET revision=revision+1 WHERE owner=? AND revision=?",
        owner,
        keepRevision,
      );
      return;
    }
    this.store.run(
      "DELETE FROM semantic_inbox WHERE owner=? AND owner IN (SELECT id FROM memory_owners WHERE bot=?)",
      owner,
      this.bot,
    );
  }

  private evidence(owner: number, revision: number, id: number) {
    const row = this.store.get<Evidence>(
      `
        SELECT t.id,t.text FROM transcripts t JOIN memory_owners o
          ON t.bot=o.bot AND t.channel=o.channel AND t.sender_id=o.sender_id AND t.chat_id=o.chat_id
        WHERE o.id=? AND o.bot=? AND o.enabled=1 AND o.revision=? AND t.id=? AND t.role='user' AND t.at>?
      `,
      owner,
      this.bot,
      revision,
      id,
      this.now() - 90 * 86_400_000,
    );
    if (row && eligibleEvidence(row.text)) return row;
  }

  private claim() {
    const now = this.now();
    this.store.run(
      "DELETE FROM semantic_calls WHERE bot=? AND at<=?",
      this.bot,
      now - 86_400_000,
    );
    const budget = this.store.get<{ calls: number; last: number | null }>(
      "SELECT count(*) calls,max(at) last FROM semantic_calls WHERE bot=?",
      this.bot,
    )!;
    if (
      budget.calls >= DAILY_CALLS ||
      (budget.last !== null && now - budget.last < 15_000)
    )
      return;
    // Alternate owners: the owner served last waits behind any other.
    const first = this.store.get<{ owner: number }>(
      "SELECT i.owner FROM semantic_inbox i JOIN memory_owners o ON o.id=i.owner WHERE o.bot=? ORDER BY i.owner=?, i.id LIMIT 1",
      this.bot,
      this.lastOwner ?? -1,
    );
    if (!first) return;
    const rows = this.store.all<{ id: number; revision: number }>(
      "SELECT id,revision FROM semantic_inbox WHERE owner=? ORDER BY id LIMIT 6",
      first.owner,
    );
    const inputs: (Evidence & { revision: number })[] = [];
    let bytes = 0;
    for (const row of rows) {
      const input = this.evidence(first.owner, row.revision, row.id);
      if (!input) {
        this.store.run("DELETE FROM semantic_inbox WHERE id=?", row.id);
        continue;
      }
      bytes += Buffer.byteLength(input.text);
      if (bytes > 3_000) break;
      inputs.push({ ...input, revision: row.revision });
    }
    // Serialize before consuming anything. Shrink the batch until it fits;
    // drop a single input that never can, without spending a call.
    let prepared: ReturnType<typeof this.prepare> | undefined;
    while (inputs.length) {
      prepared = this.prepare(
        first.owner,
        inputs.map(({ id, text }) => ({ id, text })),
      );
      if (!prepared || Buffer.byteLength(prepared.prompt) <= 8_000) break;
      prepared = undefined;
      if (inputs.length > 1) inputs.pop();
      else {
        this.store.run("DELETE FROM semantic_inbox WHERE id=?", inputs[0].id);
        inputs.pop();
      }
    }
    for (const { id } of inputs)
      this.store.run("DELETE FROM semantic_inbox WHERE id=?", id);
    // Preparation can discard every remaining input, even after shrinking.
    if (!prepared) return;
    // Reserve before dispatch. A crash or failure still counts and is never retried.
    this.store.run("INSERT INTO semantic_calls VALUES(?,?)", this.bot, now);
    this.lastOwner = first.owner;
    return {
      ...first,
      inputs: inputs.map(({ id, text }) => ({ id, text })),
      revision: inputs.at(-1)!.revision,
      prepared,
    };
  }

  private async process() {
    if (this.closed || !this.run) return;
    const run = this.run;
    const generation = this.generation;
    const batch = transaction(this.store.db, () => this.claim());
    if (!batch) return;
    const { prompt, apply } = batch.prepared;
    const controller = new AbortController();
    const { signal } = controller;
    this.active = { owner: batch.owner, controller };
    const current = () => !this.closed && this.generation === generation;
    const timeout = setTimeout(() => {
      if (current())
        this.recordOutcome(batch.owner, new ReviewFailure("timeout"));
      controller.abort();
    }, 15_000).unref();
    try {
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      let output;
      try {
        output = await Promise.race([run(prompt, signal), aborted]);
      } catch (error) {
        if (current() && !signal.aborted)
          this.recordOutcome(
            batch.owner,
            error instanceof ReviewFailure
              ? error
              : new ReviewFailure("execution"),
          );
        return;
      }
      if (!current() || signal.aborted) return;
      if (typeof output !== "string" || Buffer.byteLength(output) > 8_000) {
        this.recordOutcome(
          batch.owner,
          new ReviewFailure(typeof output === "string" ? "limit" : "output"),
        );
        return;
      }
      const applied = transaction(this.store.db, () => {
        if (
          !batch.inputs.every(
            ({ id, text }) =>
              this.evidence(batch.owner, batch.revision, id)?.text === text,
          )
        )
          return "stale";
        // A storage error rolls the whole transaction back and propagates.
        return apply(output);
      });
      if (applied !== "stale")
        this.recordOutcome(
          batch.owner,
          applied === false ? new ReviewFailure("output") : null,
        );
    } catch {
      if (current() && !signal.aborted)
        this.recordOutcome(batch.owner, new ReviewFailure("storage"));
    } finally {
      clearTimeout(timeout);
      const reschedule = this.reschedule;
      this.reschedule = false;
      this.active = undefined;
      if (reschedule) this.schedule();
    }
  }
}
