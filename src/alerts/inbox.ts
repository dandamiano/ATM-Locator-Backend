/**
 * @module alerts/inbox
 * @layer service
 * @description The alerts in the back office: the same events as the alert emails, worked out from
 * the status history, so they show even when no mail server is set up. An ATM out of action longer
 * than the bank's alert time, and one that works again after such an outage (for 3 days).
 * Planned maintenance is never an alert.
 */

import { pool } from '../db/pool.js';

const OUT_OF_ACTION = ['out_of_service', 'out_of_cash', 'temporarily_unavailable', 'maintenance'];
const RESTORED_DAYS = 3;
const MAX_ITEMS = 50;

type Row = {
  kind: 'down' | 'restored';
  atm_id: string;
  atm_name: string;
  site_code: string;
  status: string;
  since: Date | null;
  at: Date;
  note: string | null;
};

/**
 * Outages are runs of out-of-action rows between rows in which the ATM worked (or was in planned
 * maintenance), as in the dashboard. `at` is when the event became an alert.
 */
export async function listAlerts(bankId: string, userId: string) {
  const [{ rows }, seen] = await Promise.all([
    pool.query<Row>(
      `WITH numbered AS (
         SELECT h.*, h.status = ANY($2::text[]) AND h.planned_id IS NULL AS down,
                COUNT(*) FILTER (WHERE h.status <> ALL($2::text[]) OR h.planned_id IS NOT NULL)
                  OVER (PARTITION BY h.atm_id ORDER BY h.id) AS outage,
                LEAD(h.status) OVER (PARTITION BY h.atm_id ORDER BY h.id) AS next_status
         FROM atm_status_history h
         WHERE h.bank_id = $1
       ),
       outages AS (
         SELECT atm_id,
                (ARRAY_AGG(COALESCE(started_at, recorded_at) ORDER BY id))[1] AS since,
                (ARRAY_AGG(started_at ORDER BY id))[1] IS NOT NULL AS since_known,
                (ARRAY_AGG(ended_at ORDER BY id DESC))[1] AS ended_at,
                (ARRAY_AGG(next_status ORDER BY id DESC))[1] AS next_status,
                (ARRAY_AGG(status ORDER BY id DESC))[1] AS status,
                (ARRAY_AGG(note ORDER BY id DESC) FILTER (WHERE note IS NOT NULL))[1] AS note
         FROM numbered WHERE down
         GROUP BY atm_id, outage
       ),
       events AS (
         SELECT 'down' AS kind, o.atm_id, o.status,
                CASE WHEN o.since_known THEN o.since END AS since,
                o.since + b.alert_after_minutes * interval '1 minute' AS at, o.note
         FROM outages o JOIN banks b ON b.id = $1
         WHERE o.ended_at IS NULL
           AND o.since <= now() - b.alert_after_minutes * interval '1 minute'
         UNION ALL
         SELECT 'restored', o.atm_id, o.status, CASE WHEN o.since_known THEN o.since END,
                o.ended_at, o.note
         FROM outages o JOIN banks b ON b.id = $1
         WHERE o.next_status = 'operational'
           AND o.ended_at > now() - $3 * interval '1 day'
           AND o.ended_at - o.since >= b.alert_after_minutes * interval '1 minute'
       )
       SELECT e.kind, e.atm_id, a.name AS atm_name, a.site_code, e.status, e.since, e.at, e.note
       FROM events e JOIN atms a ON a.id = e.atm_id
       WHERE a.retired_at IS NULL
       ORDER BY e.at DESC
       LIMIT ${MAX_ITEMS}`,
      [bankId, OUT_OF_ACTION, RESTORED_DAYS],
    ),
    pool.query<{ alerts_seen_at: Date | null }>(`SELECT alerts_seen_at FROM users WHERE id = $1`, [
      userId,
    ]),
  ]);
  const seenAt = seen.rows[0]?.alerts_seen_at?.getTime() ?? 0;
  const items = rows.map((row) => ({
    kind: row.kind,
    atmId: row.atm_id,
    atmName: row.atm_name,
    siteCode: row.site_code,
    status: row.status,
    since: row.since?.toISOString() ?? null,
    at: row.at.toISOString(),
    note: row.note,
    unread: row.at.getTime() > seenAt,
  }));
  return { items, unread: items.filter((item) => item.unread).length };
}

export async function markAlertsSeen(userId: string) {
  await pool.query(`UPDATE users SET alerts_seen_at = now() WHERE id = $1`, [userId]);
}
