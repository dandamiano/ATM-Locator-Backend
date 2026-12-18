/**
 * @module reports/dashboard
 * @layer service
 * @description History and queue figures for a bank's dashboard and monthly report, for a period
 * of the last N days, one week or one calendar month. Days and hours are local time.
 *
 * Planned maintenance (status rows with a planned_id) counts neither as downtime nor in
 * availability: the bank told its customers in advance.
 */

import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { listUpcoming } from '../maintenance/service.js';

/** Statuses in which customers cannot withdraw cash. */
export const OUT_OF_ACTION = [
  'out_of_service',
  'out_of_cash',
  'temporarily_unavailable',
  'maintenance',
];

/** With fewer reports, an ATM's average queue says too little to rank it. */
const MIN_REPORTS = 3;
const TOP = 5;

/** Shorter outages are corrected mistakes, not repairs. */
const MIN_OUTAGE_SEC = 60;

const percent = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

/**
 * The last `days` local days until now, one calendar month ("2026-11"), or the seven days from a
 * Monday ("2026-12-07").
 */
export type Period = { days: number } | { month: string } | { week: string };

/**
 * The moments a period starts and ends (now, for one still running), and the period to compare
 * with: the same stretch of time one period earlier. Today until now is compared with yesterday
 * until the same hour, not with the whole of yesterday.
 */
type Window = { starts: Date; ends: Date; previousStarts: Date; previousEnds: Date; days: number };

async function windowOf(period: Period): Promise<Window> {
  const tz = config.reportTimeZone;
  const { rows } = await pool.query<{
    starts: Date;
    ends: Date;
    previous_starts: Date;
    previous_ends: Date;
    days: number;
  }>(
    'week' in period
      ? `WITH p AS (
           SELECT $2::date::timestamp AT TIME ZONE $1 AS starts,
                  LEAST(($2::date + 7)::timestamp AT TIME ZONE $1, now()) AS ends,
                  ($2::date - 7)::timestamp AT TIME ZONE $1 AS previous_starts,
                  $2::date::timestamp AT TIME ZONE $1 AS previous_ends
         )
         SELECT *, 7 AS days FROM p`
      : 'days' in period
      ? `WITH p AS (
           SELECT (date_trunc('day', now() AT TIME ZONE $1) - ($2::int - 1) * interval '1 day')
                    AT TIME ZONE $1 AS starts,
                  now() AS ends,
                  (date_trunc('day', now() AT TIME ZONE $1) - (2 * $2::int - 1) * interval '1 day')
                    AT TIME ZONE $1 AS previous_starts,
                  now() - $2::int * interval '1 day' AS previous_ends
         )
         SELECT *, $2::int AS days FROM p`
      : `WITH m AS (SELECT to_date($2, 'YYYY-MM')::timestamp AS first),
         p AS (
           SELECT m.first AT TIME ZONE $1 AS starts,
                  LEAST((m.first + interval '1 month') AT TIME ZONE $1, now()) AS ends,
                  (m.first - interval '1 month') AT TIME ZONE $1 AS previous_starts
           FROM m
         )
         SELECT starts, ends, previous_starts,
                LEAST(starts, ends - interval '1 month') AS previous_ends,
                (date_trunc('day', (ends - interval '1 microsecond') AT TIME ZONE $1)::date
                  - (starts AT TIME ZONE $1)::date + 1) AS days
         FROM p`,
    [tz, 'days' in period ? period.days : 'week' in period ? period.week : period.month],
  );
  const row = rows[0]!;
  return {
    starts: row.starts,
    ends: row.ends,
    previousStarts: row.previous_starts,
    previousEnds: row.previous_ends,
    days: row.days,
  };
}

/** Seconds of a status row that fall between $2 and $3. */
const OVERLAP = `EXTRACT(EPOCH FROM
  LEAST(COALESCE(h.ended_at, now()), $3) - GREATEST(h.recorded_at, $2))::float8`;
const OVERLAPS = `h.recorded_at < $3 AND COALESCE(h.ended_at, now()) > $2`;

/**
 * One row per outage: all statuses out of action between two moments in which the ATM worked.
 * `statuses` is the parameter that holds OUT_OF_ACTION.
 */
const outagesOf = (statuses: string) => `
  numbered AS (
    SELECT h.*, h.status = ANY(${statuses}::text[]) AND h.planned_id IS NULL AS down,
           COUNT(*) FILTER (WHERE h.status <> ALL(${statuses}::text[]) OR h.planned_id IS NOT NULL)
             OVER (PARTITION BY h.atm_id ORDER BY h.id) AS outage,
           LEAD(h.status) OVER (PARTITION BY h.atm_id ORDER BY h.id) AS next_status
    FROM atm_status_history h
    WHERE h.bank_id = $1
  ),
  outages AS (
    SELECT atm_id,
           (ARRAY_AGG(started_at ORDER BY id))[1] AS since,
           (ARRAY_AGG(ended_at ORDER BY id DESC))[1] AS ended_at,
           (ARRAY_AGG(next_status ORDER BY id DESC))[1] AS next_status
    FROM numbered
    WHERE down
    GROUP BY atm_id, outage
  )`;

async function dailyAvailability(bankId: string, w: Window) {
  const { rows } = await pool.query<{ day: string; up: number | null; total: number | null }>(
    `WITH days AS (
       SELECT to_char(d, 'YYYY-MM-DD') AS day,
              d AT TIME ZONE $4 AS starts,
              LEAST((d + interval '1 day') AT TIME ZONE $4, $3) AS ends
       FROM generate_series(
         date_trunc('day', $2::timestamptz AT TIME ZONE $4),
         date_trunc('day', ($3::timestamptz - interval '1 microsecond') AT TIME ZONE $4),
         interval '1 day'
       ) d
     ),
     parts AS (
       SELECT days.day, h.status,
              -- LEAST and GREATEST skip nulls, so a day without records needs its own case.
              CASE WHEN h.id IS NOT NULL THEN EXTRACT(EPOCH FROM
                LEAST(COALESCE(h.ended_at, now()), days.ends) - GREATEST(h.recorded_at, days.starts)
              )::float8 END AS seconds
       FROM days
       LEFT JOIN atm_status_history h
         ON h.bank_id = $1
        AND h.planned_id IS NULL
        AND h.recorded_at < days.ends
        AND COALESCE(h.ended_at, now()) > days.starts
     )
     SELECT day, SUM(seconds) FILTER (WHERE status = 'operational') AS up, SUM(seconds) AS total
     FROM parts GROUP BY day ORDER BY day`,
    [bankId, w.starts, w.ends, config.reportTimeZone],
  );
  const sum = (key: 'up' | 'total') => rows.reduce((all, row) => all + (row[key] ?? 0), 0);

  return {
    availability: percent(sum('up'), sum('total')),
    dailyAvailability: rows.map((row) => ({
      date: row.day,
      percent: percent(row.up ?? 0, row.total ?? 0),
    })),
  };
}

/** Since when each ATM that is out of action now has been so; null if that is not known. */
async function currentOutages(bankId: string) {
  const { rows } = await pool.query<{ atm_id: string; since: Date | null }>(
    `WITH ${outagesOf('$2')} SELECT atm_id, since FROM outages WHERE ended_at IS NULL`,
    [bankId, OUT_OF_ACTION],
  );
  return rows.map((row) => ({ atmId: row.atm_id, since: row.since?.toISOString() ?? null }));
}

/** Repairs: outages that ended with the ATM working again between `starts` and `ends`. */
async function repairs(bankId: string, starts: Date, ends: Date) {
  const { rows } = await pool.query<{ count: number; seconds: number | null }>(
    `WITH ${outagesOf('$4')}
     SELECT COUNT(*)::int AS count,
            AVG(EXTRACT(EPOCH FROM ended_at - since))::float8 AS seconds
     FROM outages
     WHERE next_status = 'operational'
       AND ended_at >= $2 AND ended_at < $3
       AND ended_at - since >= $5 * interval '1 second'`,
    [bankId, starts, ends, OUT_OF_ACTION, MIN_OUTAGE_SEC],
  );
  const { count, seconds } = rows[0]!;
  return { count, averageSeconds: seconds == null ? null : Math.round(seconds) };
}

/**
 * The period to compare with (see Window). Availability is left out unless the history covers
 * that whole period, so that a part is never compared with a whole.
 */
async function previousPeriod(bankId: string, w: Window) {
  const { rows } = await pool.query<{
    from: string;
    covered: boolean;
    up: number | null;
    total: number | null;
    reports: number;
  }>(
    `SELECT to_char($2::timestamptz AT TIME ZONE $4, 'YYYY-MM-DD') AS from,
            COALESCE((SELECT MIN(recorded_at) FROM atm_status_history WHERE bank_id = $1)
              <= $2, false) AS covered,
            (SELECT SUM(${OVERLAP}) FILTER (WHERE h.status = 'operational')
             FROM atm_status_history h
             WHERE h.bank_id = $1 AND h.planned_id IS NULL AND ${OVERLAPS}) AS up,
            (SELECT SUM(${OVERLAP})
             FROM atm_status_history h
             WHERE h.bank_id = $1 AND h.planned_id IS NULL AND ${OVERLAPS}) AS total,
            (SELECT COUNT(*)::int
             FROM queue_observations o
             JOIN atms a ON a.id = o.atm_id AND a.retired_at IS NULL
             WHERE a.bank_id = $1 AND o.observed_at >= $2 AND o.observed_at < $3) AS reports`,
    [bankId, w.previousStarts, w.previousEnds, config.reportTimeZone],
  );
  const row = rows[0]!;
  return {
    from: row.from,
    availability: row.covered ? percent(row.up ?? 0, row.total ?? 0) : null,
    reportCount: row.reports,
  };
}

/** Time out of action in the period, per status: shows whether cash or repairs cost the most. */
async function downtimeByStatus(bankId: string, w: Window) {
  const { rows } = await pool.query<{ status: string; seconds: number }>(
    `SELECT h.status, SUM(${OVERLAP}) AS seconds
     FROM atm_status_history h
     JOIN atms a ON a.id = h.atm_id AND a.retired_at IS NULL
     WHERE h.bank_id = $1 AND h.status = ANY($4::text[]) AND h.planned_id IS NULL AND ${OVERLAPS}
     GROUP BY h.status
     ORDER BY seconds DESC`,
    [bankId, w.starts, w.ends, OUT_OF_ACTION],
  );
  return rows.map((row) => ({ status: row.status, seconds: Math.round(row.seconds) }));
}

async function mostDowntime(bankId: string, w: Window) {
  const { rows } = await pool.query<{ id: string; name: string; seconds: number }>(
    `SELECT a.id, a.name, SUM(${OVERLAP}) AS seconds
     FROM atm_status_history h
     JOIN atms a ON a.id = h.atm_id AND a.retired_at IS NULL
     WHERE h.bank_id = $1 AND h.status = ANY($4::text[]) AND h.planned_id IS NULL AND ${OVERLAPS}
     GROUP BY a.id
     ORDER BY seconds DESC, a.name
     LIMIT ${TOP}`,
    [bankId, w.starts, w.ends, OUT_OF_ACTION],
  );
  return rows.map((row) => ({
    atmId: row.id,
    name: row.name,
    downSeconds: Math.round(row.seconds),
  }));
}

/** Planned maintenance in the period, which is left out of the other figures. */
async function plannedSeconds(bankId: string, w: Window) {
  const { rows } = await pool.query<{ seconds: number | null }>(
    `SELECT SUM(${OVERLAP}) AS seconds
     FROM atm_status_history h
     JOIN atms a ON a.id = h.atm_id AND a.retired_at IS NULL
     WHERE h.bank_id = $1 AND h.planned_id IS NOT NULL AND ${OVERLAPS}`,
    [bankId, w.starts, w.ends],
  );
  return Math.round(rows[0]!.seconds ?? 0);
}

async function busyHours(bankId: string, w: Window) {
  const { rows } = await pool.query<{ hour: number; average: number; reports: number }>(
    `SELECT EXTRACT(HOUR FROM o.observed_at AT TIME ZONE $4)::int AS hour,
            ROUND(AVG(o.count), 1)::float8 AS average,
            COUNT(*)::int AS reports
     FROM queue_observations o
     JOIN atms a ON a.id = o.atm_id AND a.retired_at IS NULL
     WHERE a.bank_id = $1 AND o.observed_at >= $2 AND o.observed_at <= $3
     GROUP BY hour ORDER BY hour`,
    [bankId, w.starts, w.ends, config.reportTimeZone],
  );
  return rows.map(({ hour, average, reports }) => ({
    hour,
    averageQueue: average,
    reportCount: reports,
  }));
}

async function busiestAtms(bankId: string, w: Window) {
  const { rows } = await pool.query<{ id: string; name: string; average: number; reports: number }>(
    `SELECT a.id, a.name, ROUND(AVG(o.count), 1)::float8 AS average, COUNT(*)::int AS reports
     FROM queue_observations o
     JOIN atms a ON a.id = o.atm_id AND a.retired_at IS NULL
     WHERE a.bank_id = $1 AND o.observed_at >= $2 AND o.observed_at <= $3
     GROUP BY a.id
     HAVING COUNT(*) >= ${MIN_REPORTS}
     ORDER BY AVG(o.count) DESC, a.name
     LIMIT ${TOP}`,
    [bankId, w.starts, w.ends],
  );
  return rows.map((row) => ({
    atmId: row.id,
    name: row.name,
    averageQueue: row.average,
    reportCount: row.reports,
  }));
}

async function recordedSince(bankId: string) {
  const { rows } = await pool.query<{ since: Date | null }>(
    `SELECT MIN(recorded_at) AS since FROM atm_status_history WHERE bank_id = $1`,
    [bankId],
  );
  return rows[0]!.since?.toISOString() ?? null;
}

export async function bankDashboard(bankId: string, period: Period) {
  const w = await windowOf(period);
  const [
    since,
    daily,
    outages,
    repaired,
    downtime,
    hours,
    busiest,
    previous,
    repairedBefore,
    causes,
    planned,
    maintenance,
  ] = await Promise.all([
      recordedSince(bankId),
      dailyAvailability(bankId, w),
      currentOutages(bankId),
      repairs(bankId, w.starts, w.ends),
      mostDowntime(bankId, w),
      busyHours(bankId, w),
      busiestAtms(bankId, w),
      previousPeriod(bankId, w),
      repairs(bankId, w.previousStarts, w.previousEnds),
      downtimeByStatus(bankId, w),
      plannedSeconds(bankId, w),
      listUpcoming(bankId),
    ]);
  return {
    days: w.days,
    recordedSince: since,
    ...daily,
    outages,
    repairs: repaired,
    mostDowntime: downtime,
    downtimeByStatus: causes,
    plannedMaintenanceSeconds: planned,
    // Running now, or starting within a week.
    plannedMaintenance: maintenance,
    busyHours: hours,
    busiestAtms: busiest,
    previous: { ...previous, repairs: repairedBefore },
  };
}
