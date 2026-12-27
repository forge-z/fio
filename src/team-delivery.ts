import { transaction, type Store, type TeamTaskRow } from "./store.js";
import type { TeamOrigin, TeamPeer, TeamTaskRequest } from "./team.js";

export const MAX_HOPS = 3;

export function sameOrigin(row: TeamTaskRow, origin: TeamOrigin) {
  return (
    row.bot === origin.bot &&
    row.requester_chat_id === origin.chatId &&
    row.requester_thread_id === (origin.threadId ?? null) &&
    row.requester_channel === origin.channel &&
    row.requester_session === origin.sessionRowId &&
    row.requester_scope === origin.scope &&
    row.requester_senders === JSON.stringify(origin.senders)
  );
}

function matchingTask(store: Store, request: TeamTaskRequest, target: string) {
  const row = store.getTeamTask(request.id);
  if (
    row?.state === "open" &&
    row.target_bot === target &&
    row.task === request.task &&
    row.path === JSON.stringify(request.path) &&
    row.parent_task_id === (request.parentTaskId ?? null) &&
    sameOrigin(row, request.origin)
  )
    return row;
}

// Only the native task ID and its recorded parent links identify a return.
// The receiving bot's name, prompt contents and completion order do not.
export function teamOwner(
  store: Store,
  peers: readonly TeamPeer[],
  request: TeamTaskRequest,
  target: string,
) {
  const { origin, path } = request;
  if (
    path.length < 2 ||
    path.length > MAX_HOPS + 1 ||
    path[0] !== origin.bot ||
    path.at(-1) !== target ||
    new Set(path).size !== path.length
  )
    return;
  const peer = (name: string) =>
    peers.find((p) => p.botConfig.name === name && p.botConfig.enabled);
  const owner = peer(origin.bot);
  if (!owner?.acceptsTeamOrigin(origin)) return;
  let row = matchingTask(store, request, target);
  for (let i = path.length - 1; i > 0; i--) {
    const from = peer(path[i - 1]);
    const to = peer(path[i]);
    if (
      !row ||
      !sameOrigin(row, origin) ||
      row.state === "cancelled" ||
      row.requester_bot !== path[i - 1] ||
      row.target_bot !== path[i] ||
      row.path !== JSON.stringify(path.slice(0, i + 1)) ||
      !from ||
      !to ||
      !from.botConfig.teams.some((tag) => to.botConfig.teams.includes(tag))
    )
      return;
    if (i === 1) return row.parent_task_id === null ? owner : undefined;
    if (row.parent_task_id === null) return;
    row = store.getTeamTask(row.parent_task_id);
  }
}

function notice(row: TeamTaskRow) {
  if (row.state === "done" && row.result)
    return `Teammate ${row.target_bot} (task #${row.id}):\n\n${row.result}`;
  if (row.state === "failed")
    return `Teammate ${row.target_bot} failed task #${row.id}.`;
}

function groupSenders(origin: TeamOrigin) {
  if (origin.channel === "telegram" && origin.chatId.startsWith("-"))
    return [...origin.senders];
}

/** Commit the terminal transition and its sole delivery intent together. */
export function finishTeamTask(
  store: Store,
  peers: readonly TeamPeer[],
  request: TeamTaskRequest,
  target: string,
  outcome: { result: string } | { error: string },
  now: number,
) {
  const owner = transaction(store.db, () => {
    const lead = teamOwner(store, peers, request, target);
    if (!lead) {
      // A stale owner can retire its own task, not another task whose ID
      // happens to have been supplied with mismatched request data.
      if (!matchingTask(store, request, target)) return;
      store.completeTeamTask(
        request.id,
        "failed",
        { error: "Team origin no longer active." },
        now,
      );
      return;
    }
    if (
      !store.completeTeamTask(
        request.id,
        "result" in outcome ? "done" : "failed",
        outcome,
        now,
      )
    )
      return;
    // Nested results belong to their requesting task, never its ancestor's chat.
    if (request.parentTaskId !== undefined) return;
    const text = notice(store.getTeamTask(request.id)!);
    if (!text) return;
    const { origin } = request;
    const id = store.enqueue(
      origin.bot,
      origin.chatId,
      text,
      undefined,
      now,
      undefined,
      groupSenders(origin),
      origin.channel,
      origin.threadId,
      origin.channel === "whatsapp" ? "markdown" : undefined,
    );
    store.run("UPDATE outbox SET team_task_id=? WHERE id=?", request.id, id);
    return lead;
  });
  if (owner) void owner.flush();
}

export interface TeamDelivery {
  team_task_id: number | null;
  bot: string;
  chat_id: string;
  thread_id: number | null;
  text: string;
  channel: string | null;
  telegram_sender_ids: string | null;
}

/** Rebuild authorization from the task on every dispatch, including after restart. */
export function teamDeliveryCurrent(
  store: Store,
  delivery: TeamDelivery,
  allowed: (origin: TeamOrigin, target: string) => boolean,
) {
  const row = delivery.team_task_id && store.getTeamTask(delivery.team_task_id);
  if (
    !row ||
    row.parent_task_id !== null ||
    row.completed_at === null ||
    row.requester_bot !== row.bot ||
    row.target_bot === row.bot ||
    row.path !== JSON.stringify([row.bot, row.target_bot]) ||
    !row.requester_session ||
    !row.requester_scope ||
    !row.requester_senders ||
    row.bot !== delivery.bot ||
    row.requester_chat_id !== delivery.chat_id ||
    row.requester_thread_id !== delivery.thread_id ||
    row.requester_channel !== delivery.channel ||
    notice(row) !== delivery.text
  )
    return false;
  let senders: unknown;
  try {
    senders = JSON.parse(row.requester_senders);
  } catch {
    return false;
  }
  if (
    !Array.isArray(senders) ||
    !senders.length ||
    !senders.every((id) => typeof id === "string")
  )
    return false;
  const origin: TeamOrigin = {
    bot: row.bot,
    chatId: row.requester_chat_id,
    threadId: row.requester_thread_id ?? undefined,
    channel: row.requester_channel,
    senders,
    sessionRowId: row.requester_session,
    scope: row.requester_scope,
  };
  return (
    delivery.telegram_sender_ids ===
      (groupSenders(origin)?.join(",") ?? null) &&
    allowed(origin, row.target_bot)
  );
}
