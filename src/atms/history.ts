/**
 * @module atms/history
 * @layer service
 * @description One ATM's status history: every change with who made it and why, and its
 * availability per day. Planned maintenance is shown but, as everywhere, not counted.
 */

import { config } from '../config.js';
import { pool, type DbClient } from '../db/pool.js';
import { AppError } from '../http/errors.js';

export const HISTORY_DAYS = [7, 30, 90] as const;

/** Records the person and reason on the ATM's current status row, after a status change. */
export async function noteStatusChange(
  db: DbClient,
  atmIds: string[],
  actorUserId: string,
  note?: string,
) {
  await db.query(
    `UPDATE atm_status_history SET changed_by = $2, note = $3
     WHERE atm_id = ANY($1::uuid[]) AND ended_at IS NULL`,
    [atmIds, actorUserId, note?.trim() || null],
  );
}

type Row = {
  status: string;
  started_at: Date | null;
  recorded_at: Date;
  ended_at: Date | null;
  note: string | null;
  changed_by: string | null;
  planned_note: string | null;
  planned: boolean;
};

export async function atmHistory(bankId: string, atmId: string, days: number) {
  const atm = await pool.query(`SELECT 1 FROM atms WHERE id = $1 AND bank_id = $2`, [atmId, bankId]);
  if (atm.rowCount === 0) throw new AppError('not_found', 'ATM not found');
  const tz = config.reportTimeZone;
  const starts = `(date_trunc('day', now() AT TIME ZONE $3) - ($4::int - 1) * interval '1 day') AT TIME ZONE $3`;

  const [changes, daily] = await Promise.all([
    pool.query<Row>(
      `SELECT h.status, h.started_at, h.recorded_at, h.ended_at, h.note,
              u.display_name AS changed_by, m.note AS planned_note, h.planned_id IS NOT NULL AS planned
       FROM atm_status_history h
       LEFT JOIN users u ON u.id = h.changed_by
       LEFT JOIN atm_maintenance m ON m.id = h.planned_id
       WHERE h.atm_id = $1 AND h.bank_id = $2
         AND COALESCE(h.ended_at, now()) > ${starts}
       ORDER BY h.id DESC
       LIMIT 200`,
      [atmId, bankId, tz, days],
    ),
    pool.query<{ day: string; up: number | null; total: number | null; planned: number | null }>(
      `WITH days AS (
         SELECT to_char(d, 'YYYY-MM-DD') AS day, d AT TIME ZONE $3 AS starts,
                LEAST((d + interval '1 day') AT TIME ZONE $3, now()) AS ends
         FROM generate_series(date_trunc('day', ${starts} AT TIME ZONE $3),
                              date_trunc('day', now() AT TIME ZONE $3), interval '1 day') d
       ),
       parts AS (
         SELECT days.day, h.status, h.planned_id IS NOT NULL AS planned,
                CASE WHEN h.id IS NOT NULL THEN EXTRACT(EPOCH FROM
                  LEAST(COALESCE(h.ended_at, now()), days.ends) - GREATEST(h.recorded_at, days.starts)
                )::float8 END AS seconds
         FROM days
         LEFT JOIN atm_status_history h
           ON h.atm_id = $1 AND h.bank_id = $2
          AND h.recorded_at < days.ends AND COALESCE(h.ended_at, now()) > days.starts
       )
       SELECT day,
              SUM(seconds) FILTER (WHERE status = 'operational' AND NOT planned) AS up,
              SUM(seconds) FILTER (WHERE NOT planned) AS total,
              SUM(seconds) FILTER (WHERE planned) AS planned
       FROM parts GROUP BY day ORDER BY day`,
      [atmId, bankId, tz, days],
    ),
  ]);

  const percent = (up: number, total: number) =>
    total > 0 ? Math.round((up / total) * 1000) / 10 : null;
  const sum = (key: 'up' | 'total' | 'planned') =>
    daily.rows.reduce((all, row) => all + (row[key] ?? 0), 0);
  const now = Date.now();

  return {
    days,
    availability: percent(sum('up'), sum('total')),
    downSeconds: Math.round(sum('total') - sum('up')),
    plannedSeconds: Math.round(sum('planned')),
    daily: daily.rows.map((row) => ({ date: row.day, percent: percent(row.up ?? 0, row.total ?? 0) })),
    items: changes.rows.map((row) => {
      const from = row.started_at ?? row.recorded_at;
      return {
        status: row.status,
        // Null for the first row, whose start was before records began.
        startedAt: row.started_at?.toISOString() ?? null,
        endedAt: row.ended_at?.toISOString() ?? null,
        seconds: Math.round(((row.ended_at?.getTime() ?? now) - from.getTime()) / 1000),
        planned: row.planned,
        note: row.planned ? row.planned_note || null : row.note,
        changedBy: row.changed_by,
      };
    }),
  };
}
