/**
 * @module reports/dashboard
 * @layer service
 * @description History and queue figures for a bank's dashboard. Days and hours are local time.
 */

import { config } from '../config.js';
import { pool } from '../db/pool.js';

/** Statuses in which customers cannot withdraw cash. */
const OUT_OF_ACTION = ['out_of_service', 'out_of_cash', 'temporarily_unavailable', 'maintenance'];

/** With fewer reports, an ATM's average queue says too little to rank it. */
const MIN_REPORTS = 3;
const TOP = 5;

/** Shorter outages are corrected mistakes, not repairs. */
const MIN_OUTAGE_SEC = 60;

const percent = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

/** Start of the first local day of a period of `$2` days that ends today, in time zone `$3`. */
const PERIOD_START = `((date_trunc('day', now() AT TIME ZONE $3) - ($2::int - 1) * interval '1 day')
  AT TIME ZONE $3)`;

/** One row per outage: all statuses out of action between two moments in which the ATM worked. */
const OUTAGES = `
  numbered AS (
    SELECT h.*, h.status = ANY($2::text[]) AS down,
           COUNT(*) FILTER (WHERE h.status <> ALL($2::text[]))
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

async function dailyAvailability(bankId: string, days: number) {
  const { rows } = await pool.query<{ day: string; up: number | null; total: number | null }>(
    `WITH days AS (
       SELECT to_char(d, 'YYYY-MM-DD') AS day,
              d AT TIME ZONE $3 AS starts,
              LEAST((d + interval '1 day') AT TIME ZONE $3, now()) AS ends
       FROM generate_series(
         date_trunc('day', now() AT TIME ZONE $3) - ($2::int - 1) * interval '1 day',
         date_trunc('day', now() AT TIME ZONE $3),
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
        AND h.recorded_at < days.ends
        AND COALESCE(h.ended_at, now()) > days.starts
     )
     SELECT day, SUM(seconds) FILTER (WHERE status = 'operational') AS up, SUM(seconds) AS total
     FROM parts GROUP BY day ORDER BY day`,
    [bankId, days, config.reportTimeZone],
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
    `WITH ${OUTAGES} SELECT atm_id, since FROM outages WHERE ended_at IS NULL`,
    [bankId, OUT_OF_ACTION],
  );
  return rows.map((row) => ({ atmId: row.atm_id, since: row.since?.toISOString() ?? null }));
}

async function repairs(bankId: string, days: number) {
  const { rows } = await pool.query<{ count: number; seconds: number | null }>(
    `WITH ${OUTAGES.replaceAll('$2', '$4')}
     SELECT COUNT(*)::int AS count,
            AVG(EXTRACT(EPOCH FROM ended_at - since))::float8 AS seconds
     FROM outages
     WHERE next_status = 'operational'
       AND ended_at >= ${PERIOD_START}
       AND ended_at - since >= $5 * interval '1 second'`,
    [bankId, days, config.reportTimeZone, OUT_OF_ACTION, MIN_OUTAGE_SEC],
  );
  const { count, seconds } = rows[0]!;
  return { count, averageSeconds: seconds == null ? null : Math.round(seconds) };
}

async function mostDowntime(bankId: string, days: number) {
  const { rows } = await pool.query<{ id: string; name: string; seconds: number }>(
    `SELECT a.id, a.name,
            SUM(EXTRACT(EPOCH FROM
              COALESCE(h.ended_at, now()) - GREATEST(h.recorded_at, ${PERIOD_START})
            ))::float8 AS seconds
     FROM atm_status_history h
     JOIN atms a ON a.id = h.atm_id AND a.retired_at IS NULL
     WHERE h.bank_id = $1
       AND h.status = ANY($4::text[])
       AND COALESCE(h.ended_at, now()) > ${PERIOD_START}
     GROUP BY a.id
     ORDER BY seconds DESC, a.name
     LIMIT ${TOP}`,
    [bankId, days, config.reportTimeZone, OUT_OF_ACTION],
  );
  return rows.map((row) => ({
    atmId: row.id,
    name: row.name,
    downSeconds: Math.round(row.seconds),
  }));
}

async function busyHours(bankId: string, days: number) {
  const { rows } = await pool.query<{ hour: number; average: number; reports: number }>(
    `SELECT EXTRACT(HOUR FROM o.observed_at AT TIME ZONE $3)::int AS hour,
            ROUND(AVG(o.count), 1)::float8 AS average,
            COUNT(*)::int AS reports
     FROM queue_observations o
     JOIN atms a ON a.id = o.atm_id AND a.retired_at IS NULL
     WHERE a.bank_id = $1 AND o.observed_at >= ${PERIOD_START} AND o.observed_at <= now()
     GROUP BY hour ORDER BY hour`,
    [bankId, days, config.reportTimeZone],
  );
  return rows.map(({ hour, average, reports }) => ({
    hour,
    averageQueue: average,
    reportCount: reports,
  }));
}

async function busiestAtms(bankId: string, days: number) {
  const { rows } = await pool.query<{ id: string; name: string; average: number; reports: number }>(
    `SELECT a.id, a.name, ROUND(AVG(o.count), 1)::float8 AS average, COUNT(*)::int AS reports
     FROM queue_observations o
     JOIN atms a ON a.id = o.atm_id AND a.retired_at IS NULL
     WHERE a.bank_id = $1 AND o.observed_at >= ${PERIOD_START} AND o.observed_at <= now()
     GROUP BY a.id
     HAVING COUNT(*) >= ${MIN_REPORTS}
     ORDER BY AVG(o.count) DESC, a.name
     LIMIT ${TOP}`,
    [bankId, days, config.reportTimeZone],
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

export async function bankDashboard(bankId: string, days: number) {
  const [since, daily, outages, repaired, downtime, hours, busiest] = await Promise.all([
    recordedSince(bankId),
    dailyAvailability(bankId, days),
    currentOutages(bankId),
    repairs(bankId, days),
    mostDowntime(bankId, days),
    busyHours(bankId, days),
    busiestAtms(bankId, days),
  ]);
  return {
    days,
    recordedSince: since,
    ...daily,
    outages,
    repairs: repaired,
    mostDowntime: downtime,
    busyHours: hours,
    busiestAtms: busiest,
  };
}
