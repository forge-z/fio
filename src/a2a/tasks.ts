import { createHmac, randomBytes, randomUUID } from "node:crypto";

const taskTtlMs = 15 * 60_000;
const deadlineMs = 55_000;
const maxTasks = 256;
const concurrency = 4;
export const textLimit = 32_768;

const states = [
  "UNSPECIFIED",
  "SUBMITTED",
  "WORKING",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "INPUT_REQUIRED",
  "REJECTED",
  "AUTH_REQUIRED",
] as const;
type State = `TASK_STATE_${(typeof states)[number]}`;
export const taskStates = new Set<string>(
  states.map((state) => `TASK_STATE_${state}`),
);

type Task = {
  id: string;
  contextId: string;
  status: { state: State; timestamp: string };
  artifacts?: { artifactId: string; parts: { text: string }[] }[];
};

type Entry = {
  task: Task;
  peer: string;
  messageId: string;
  sequence: number;
  updated: number;
  controller: AbortController;
  input?: string;
  done: Promise<void>;
  resolve: () => void;
  timer: NodeJS.Timeout;
};

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export type Execute = (text: string, signal: AbortSignal) => Promise<string>;

type Filters = {
  contextId?: string;
  status?: string;
  after?: number;
  includeArtifacts: boolean;
};

export class InboundTasks {
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly pageKey = randomBytes(32);
  private readonly sweep = setInterval(() => this.prune(), 60_000).unref();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly execute: Execute,
    private readonly now = Date.now,
  ) {}

  private active(entry: Entry) {
    return (
      entry.task.status.state === "TASK_STATE_SUBMITTED" ||
      entry.task.status.state === "TASK_STATE_WORKING"
    );
  }

  private prune() {
    const cutoff = this.now() - taskTtlMs;
    for (const [id, entry] of this.entries)
      if (!this.active(entry) && entry.updated <= cutoff)
        this.entries.delete(id);
  }

  private setState(entry: Entry, state: State) {
    entry.updated = this.now();
    entry.task.status = {
      state,
      timestamp: new Date(entry.updated).toISOString(),
    };
  }

  private finish(entry: Entry, state: State) {
    if (!this.active(entry)) return;
    this.setState(entry, state);
    entry.input = undefined;
    clearTimeout(entry.timer);
    entry.controller.abort();
    entry.resolve();
    this.drain();
  }

  private async run(entry: Entry, input: string) {
    try {
      const text = (await this.execute(input, entry.controller.signal)).slice(
        0,
        textLimit,
      );
      if (this.active(entry)) {
        if (text)
          entry.task.artifacts = [
            { artifactId: randomUUID(), parts: [{ text }] },
          ];
        this.finish(entry, "TASK_STATE_COMPLETED");
      }
    } catch {
      this.finish(entry, "TASK_STATE_FAILED");
    } finally {
      this.running.delete(entry.task.contextId);
      this.drain();
    }
  }

  private drain() {
    if (this.closed) return;
    for (const entry of this.entries.values()) {
      if (this.running.size >= concurrency) return;
      const { contextId } = entry.task;
      if (entry.input === undefined || this.running.has(contextId)) continue;
      const input = entry.input;
      entry.input = undefined;
      this.setState(entry, "TASK_STATE_WORKING");
      this.running.set(
        contextId,
        Promise.resolve().then(() => {
          if (entry.controller.signal.aborted) {
            this.running.delete(contextId);
            this.drain();
            return;
          }
          return this.run(entry, input);
        }),
      );
    }
  }

  async send(
    peer: string,
    messageId: string,
    input: string,
    contextId: string | undefined,
    immediate: boolean,
  ) {
    this.prune();
    if (this.closed) throw new RpcError(-32000, "Server is stopping.");
    let entry = [...this.entries.values()].find(
      (item) => item.peer === peer && item.messageId === messageId,
    );
    if (!entry) {
      if (
        contextId &&
        ![...this.entries.values()].some(
          (item) => item.peer === peer && item.task.contextId === contextId,
        )
      )
        throw new RpcError(-32602, "Unknown context.");
      if (this.entries.size >= maxTasks)
        throw new RpcError(-32000, "Task store is full.");
      const updated = this.now();
      const task: Task = {
        id: randomUUID(),
        contextId: contextId ?? randomUUID(),
        status: {
          state: "TASK_STATE_SUBMITTED",
          timestamp: new Date(updated).toISOString(),
        },
      };
      let resolve!: () => void;
      const done = new Promise<void>((done) => {
        resolve = done;
      });
      const next: Entry = {
        task,
        peer,
        messageId,
        sequence: ++this.sequence,
        updated,
        input,
        controller: new AbortController(),
        done,
        resolve,
        timer: setTimeout(
          () => this.finish(next, "TASK_STATE_FAILED"),
          deadlineMs,
        ).unref(),
      };
      this.entries.set(task.id, next);
      entry = next;
      this.drain();
    }
    if (!immediate) await entry.done;
    return entry.task;
  }

  private find(peer: string, id: string) {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.peer !== peer)
      throw new RpcError(-32001, "Task not found.");
    return entry;
  }

  get(peer: string, id: string) {
    return this.find(peer, id).task;
  }

  cancel(peer: string, id: string) {
    const entry = this.find(peer, id);
    if (!this.active(entry))
      throw new RpcError(-32002, "Task is not cancelable.");
    this.finish(entry, "TASK_STATE_CANCELED");
    return entry.task;
  }

  list(peer: string, pageSize: number, pageToken: string, filters: Filters) {
    this.prune();
    const signature = (cursor: string) =>
      createHmac("sha256", this.pageKey)
        .update(JSON.stringify([peer, filters, cursor]))
        .digest("base64url");
    let after = 0;
    if (pageToken) {
      const match = /^(\d+)\.([\w-]{43})$/.exec(pageToken);
      if (!match || signature(match[1]!) !== match[2])
        throw new RpcError(-32602, "Invalid page token.");
      after = Number(match[1]);
    }
    const matches = [...this.entries.values()].filter(
      ({ peer: owner, task, updated }) =>
        owner === peer &&
        (!filters.contextId || task.contextId === filters.contextId) &&
        (!filters.status || task.status.state === filters.status) &&
        updated >= (filters.after ?? 0),
    );
    const rest = matches.filter(({ sequence }) => sequence > after);
    const page = rest.slice(0, pageSize);
    const cursor = String(page.at(-1)?.sequence);
    return {
      tasks: page.map(({ task: { artifacts, ...task } }): Task =>
        filters.includeArtifacts && artifacts ? { ...task, artifacts } : task,
      ),
      nextPageToken:
        rest.length > pageSize ? `${cursor}.${signature(cursor)}` : "",
      pageSize,
      totalSize: matches.length,
    };
  }

  async close() {
    this.closed = true;
    clearInterval(this.sweep);
    for (const entry of this.entries.values())
      this.finish(entry, "TASK_STATE_CANCELED");
    this.entries.clear();
    await Promise.all(this.running.values());
  }
}
