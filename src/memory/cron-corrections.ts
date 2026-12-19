import type { DatabaseSync } from "node:sqlite";
import { eligibleEvidence } from "./extract.js";

export interface CronCorrection {
  owner: number;
  schedule_id: number;
  run_id: number;
  created_at: number;
  enabled: number;
  text: string;
}

export function listCronCorrections(
  db: DatabaseSync,
  bot: string,
  chatId: string,
  id?: number,
) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_cron_feedback'",
      )
      .get()
  )
    return [];
  const rows = db
    .prepare(
      `SELECT f.owner,f.schedule_id,f.run_id,r.created_at,o.enabled,f.text
       FROM memory_cron_feedback f
       JOIN memory_owners o ON o.id=f.owner
       JOIN schedules s ON s.id=f.schedule_id AND s.bot=o.bot AND s.chat_id=o.chat_id
       JOIN agent_runs r ON r.id=f.run_id AND r.schedule_id=s.id
         AND r.bot=s.bot AND r.chat_id=s.chat_id AND r.text=s.text
       WHERE o.bot=? AND o.channel='telegram' AND o.chat_id=? AND o.sender_id=o.chat_id
         AND s.kind='agent' ${id === undefined ? "" : "AND s.id=?"}
       ORDER BY s.id`,
    )
    .all(
      bot,
      chatId,
      ...(id === undefined ? [] : [id]),
    ) as unknown as CronCorrection[];
  return rows.filter((row) => eligibleEvidence(row.text));
}

export function removeCronCorrection(db: DatabaseSync, row: CronCorrection) {
  return (
    db
      .prepare(
        "DELETE FROM memory_cron_feedback WHERE owner=? AND schedule_id=? AND run_id=? AND text=?",
      )
      .run(row.owner, row.schedule_id, row.run_id, row.text).changes === 1
  );
}

export function describeCronCorrection(row: CronCorrection) {
  const status = row.enabled === 1 ? "Active" : "Paused with memory off";
  return `${status} correction · run #${row.run_id} · ${new Date(row.created_at).toISOString()}\n${row.text}`;
}
