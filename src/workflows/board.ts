// The only actor here is the local operator. Nothing on a board is executable.
export class WorkflowError extends Error {}

const hour = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface Task {
  goal: string;
  steps: string[];
  reported: number;
  status: "active" | "blocked" | "paused" | "reported" | "cancelled";
  updated: number;
  note?: string;
  dismissed?: boolean;
  review?:
    | "expired"
    | {
        criterion: string;
        due: number;
        evidence?: { source: string; finding: string; at: number };
      };
}

interface FollowUp {
  id: number;
  title: string;
  due: number;
  reviewAt: number;
}

export interface Board {
  revision: number;
  task?: Task;
  followUps: FollowUp[];
}

export type Change =
  | {
      action: "start";
      goal: string;
      steps: string[];
      review?: { criterion: string; due: string };
    }
  | { action: "block" | "note"; note: string }
  | { action: "advance" | "pause" | "resume" | "cancel" | "dismiss" }
  | { action: "verify"; source: string; finding: string }
  | { action: "follow"; title: string; due: string; lead: number }
  | { action: "done" | "snooze"; id: number }
  | { action: "clear-review" | "clear" };

function deadline(value: string, now: number, days: number) {
  const ms = Date.parse(value);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{3})?)?Z$/.test(value) ||
    !Number.isFinite(ms) ||
    !iso(ms).startsWith(value.slice(0, -1)) ||
    ms <= now ||
    ms > now + days * 24 * hour
  )
    throw new WorkflowError(
      `Expected a future UTC deadline (YYYY-MM-DDTHH:mmZ) within ${days * 24} hours.`,
    );
  return ms;
}

const stallsAt = (task: Task) => task.updated + 24 * hour;

function signal(task: Task, now: number) {
  if (task.dismissed) return;
  if (task.status === "blocked") return "blocked";
  if (task.status === "active" && now >= stallsAt(task)) return "stalled";
}

export function expire(board: Board, now: number) {
  const task = board.task;
  const review = task?.review;
  if (!task || !review || review === "expired" || now < review.due + hour)
    return false;
  task.review = "expired";
  board.revision++;
  return true;
}

// Called under the same write lock as the revision and expiry checks.
export function change(board: Board, input: Change, now: number) {
  const task = board.task;
  const ongoing =
    task && task.status !== "reported" && task.status !== "cancelled";
  switch (input.action) {
    case "clear":
      delete board.task;
      board.followUps = [];
      return;
    case "follow": {
      if (board.followUps.length >= 12)
        throw new WorkflowError("Finish a follow-up first (limit 12).");
      const due = deadline(input.due, now, 365);
      board.followUps.push({
        id: board.revision + 1,
        title: input.title,
        due,
        reviewAt: due - input.lead * hour,
      });
      return;
    }
    case "done":
    case "snooze": {
      const item = board.followUps.find((entry) => entry.id === input.id);
      if (!item) throw new WorkflowError("No such follow-up on this board.");
      if (input.action === "done")
        board.followUps = board.followUps.filter((entry) => entry !== item);
      else {
        if (now < item.reviewAt)
          throw new WorkflowError("Follow-up not ready for review.");
        item.reviewAt = now + 4 * hour;
      }
      return;
    }
    case "start":
      if (ongoing)
        throw new WorkflowError("Finish or cancel the checklist first.");
      board.task = {
        status: "active",
        goal: input.goal,
        steps: input.steps,
        reported: 0,
        updated: now,
        review: input.review && {
          criterion: input.review.criterion,
          due: deadline(input.review.due, now, 1),
        },
      };
      return;
    case "clear-review":
      if (!task?.review) throw new WorkflowError("No review to clear.");
      delete task.review;
      return;
    case "verify": {
      const review = task?.review;
      if (
        task?.status !== "reported" ||
        task.reported !== task.steps.length ||
        !review ||
        review === "expired" ||
        review.evidence
      )
        throw new WorkflowError(
          "Verification requires a reported checklist and a live unverified review.",
        );
      review.evidence = {
        source: input.source,
        finding: input.finding,
        at: now,
      };
      return;
    }
    case "dismiss":
      if (!task || !signal(task, now))
        throw new WorkflowError("No task signal to dismiss.");
      task.dismissed = true;
      return;
  }
  if (!ongoing) throw new WorkflowError("No checklist in progress.");
  if (input.action === "cancel") task.status = "cancelled";
  else if (input.action === "resume") {
    if (task.status === "active") throw new WorkflowError("Already active.");
    task.status = "active";
  } else {
    if (task.status !== "active")
      throw new WorkflowError("Resume the checklist first.");
    if (input.action === "advance") {
      task.reported++;
      if (task.reported === task.steps.length) task.status = "reported";
    } else if (input.action === "pause") task.status = "paused";
    else if (input.action === "block") task.status = "blocked";
  }
  task.updated = now;
  task.note = "note" in input ? input.note : undefined;
  delete task.dismissed;
}

function assessment(task: Task | undefined, now: number, details: boolean) {
  const review = task?.review;
  if (!review || review === "expired") return { status: review ?? "none" };
  const { due, evidence, criterion } = review;
  return {
    status: evidence
      ? "verified"
      : task.status === "reported"
        ? "unverified"
        : task.status === "cancelled"
          ? "unknown"
          : "pending",
    due: iso(due),
    expires: iso(due + hour),
    overdue: !evidence && now >= due,
    late: !!evidence && evidence.at >= due,
    criterion: details ? criterion : undefined,
    evidence:
      details && evidence ? { ...evidence, at: iso(evidence.at) } : undefined,
  };
}

// Shared by the local brief and notice claims. Only the first three need
// ranking for the brief, but a single notice covers every new ready item.
export function attention({ task, followUps }: Board, now: number) {
  const issue = task && signal(task, now);
  const ready = followUps
    .filter((item) => now >= item.reviewAt)
    .sort((a, b) => a.due - b.due || a.id - b.id);
  const items = ready.map(({ id, due, reviewAt }) => ({
    key: `follow:${id}:${reviewAt}`,
    kind: now >= due ? "overdue" : "ready",
    id,
    due: iso(due),
  }));
  if (!issue) return items;
  const index =
    issue === "blocked" ? 0 : ready.filter((item) => now >= item.due).length;
  return [
    ...items.slice(0, index),
    { key: `${issue}:${task.updated}`, kind: issue },
    ...items.slice(index),
  ];
}

export type View = "status" | "review" | "due" | "brief";

export function display(board: Board, view: View, now: number) {
  const { task, followUps } = board;
  const review = assessment(task, now, view === "review");
  if (view === "review") return { review };
  if (view === "brief") {
    const items = attention(board, now);
    const checks = followUps.map(({ reviewAt }) => reviewAt);
    if (task?.status === "active" && !task.dismissed)
      checks.push(stallsAt(task));
    const next = Math.min(...checks.filter((at) => at > now));
    return {
      review,
      progress: task
        ? {
            status: task.status,
            reported: task.reported,
            total: task.steps.length,
            updated: iso(task.updated),
          }
        : null,
      count: items.length,
      nextAttentionAt: Number.isFinite(next) ? iso(next) : null,
      top: items.slice(0, 3).map(({ key: _, ...item }) => item),
    };
  }
  return {
    review,
    signal: task ? (signal(task, now) ?? null) : null,
    task:
      view === "due"
        ? undefined
        : task
          ? {
              status: task.status,
              goal: task.goal,
              steps: task.steps,
              reported: task.reported,
              next:
                task.status === "cancelled"
                  ? null
                  : (task.steps[task.reported] ?? null),
              note: task.note,
              updated: iso(task.updated),
            }
          : null,
    followUps: followUps
      .filter((item) => view !== "due" || now >= item.reviewAt)
      .sort((a, b) => a.due - b.due || a.id - b.id)
      .map((item) => ({
        ...item,
        due: iso(item.due),
        reviewAt: iso(item.reviewAt),
        ready: now >= item.reviewAt,
        overdue: now >= item.due,
      })),
  };
}
