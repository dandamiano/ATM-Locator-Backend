import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import {
  requireBankTenant,
  requireJwt,
  requireRoles,
} from '../auth/guards.js';
import { freshnessFromObservationAt } from '../wait/engine.js';
import { config } from '../config.js';
import { AppError } from '../http/errors.js';
import { bankDashboard } from './dashboard.js';
import { monthlyReportPdf } from './monthly-pdf.js';

/**
 * Which sites sent queue reports in a period. Being overdue or stale only means something for the
 * current moment, so here a site is "ok" if it reported at all and "missing" if it did not.
 */
async function periodCompliance(bankId: string, from?: string, to?: string) {
  const { rows } = await pool.query<{
    id: string;
    site_code: string;
    name: string;
    report_count: number;
    average_queue: number | null;
    last_at: Date | null;
  }>(
    `SELECT a.id, a.site_code, a.name,
            COUNT(o.id)::int AS report_count,
            ROUND(AVG(o.count), 1)::float8 AS average_queue,
            MAX(o.observed_at) AS last_at
     FROM atms a
     LEFT JOIN queue_observations o
       ON o.atm_id = a.id
      AND ($2::timestamptz IS NULL OR o.observed_at >= $2)
      AND ($3::timestamptz IS NULL OR o.observed_at <= $3)
     WHERE a.bank_id = $1 AND a.retired_at IS NULL
     GROUP BY a.id
     ORDER BY a.name`,
    [bankId, from ?? null, to ?? null],
  );

  return {
    sites: rows.map((r) => ({
      atmId: r.id,
      siteCode: r.site_code,
      name: r.name,
      compliance: r.report_count > 0 ? ('ok' as const) : ('missing' as const),
      lastObservationAt: r.last_at ? r.last_at.toISOString() : null,
      reportCount: r.report_count,
      averageQueue: r.average_queue,
    })),
  };
}

export async function reportRoutes(app: FastifyInstance) {
  const bankAuth = [
    requireJwt,
    requireBankTenant,
    requireRoles('bank_admin', 'bank_operator'),
  ];

  app.get('/bank/reports/dashboard', { preHandler: bankAuth }, async (req) => {
    // 1 is today since midnight, local time.
    const q = z
      .object({ days: z.enum(['1', '3', '7', '30', '90']).default('7') })
      .safeParse(req.query);
    if (!q.success) throw new AppError('validation_error', 'days must be 1, 3, 7, 30 or 90');
    return bankDashboard(req.authUser!.bankId!, { days: Number(q.data.days) });
  });

  // One calendar month as a PDF, for management meetings. The current month runs until now.
  app.get('/bank/reports/monthly.pdf', { preHandler: bankAuth }, async (req, reply) => {
    const q = z
      .object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })
      .safeParse(req.query);
    if (!q.success) throw new AppError('validation_error', 'month must look like 2026-11');
    const { month } = q.data;
    const thisMonth = new Intl.DateTimeFormat('en-CA', {
      timeZone: config.reportTimeZone,
      year: 'numeric',
      month: '2-digit',
    }).format(new Date());
    if (month > thisMonth) throw new AppError('validation_error', 'That month has not started yet');
    const pdf = await monthlyReportPdf(req.authUser!.bankId!, month);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="atm-report-${month}.pdf"`)
      .send(pdf);
  });

  app.get('/bank/reports/fleet-health', { preHandler: bankAuth }, async (req) => {
    const bankId = req.authUser!.bankId!;
    const { rows } = await pool.query<{ status: string; c: string }>(
      `SELECT status, COUNT(*)::text AS c
       FROM atms
       WHERE bank_id = $1 AND retired_at IS NULL
       GROUP BY status`,
      [bankId],
    );
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      const n = Number(r.c);
      byStatus[r.status] = n;
      total += n;
    }

    const staleRes = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM atms a
       LEFT JOIN wait_snapshots w ON w.atm_id = a.id
       WHERE a.bank_id = $1 AND a.retired_at IS NULL
         AND (
           w.observation_at IS NULL
           OR w.observation_at < now() - ($2 || ' seconds')::interval
         )`,
      [bankId, String(config.waitAgingSec)],
    );

    return {
      total,
      byStatus,
      staleCount: Number(staleRes.rows[0]?.c ?? 0),
    };
  });

  app.get(
    '/bank/reports/queue-compliance',
    { preHandler: bankAuth },
    async (req) => {
      const q = z
        .object({
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
        })
        .safeParse(req.query);
      if (!q.success) throw new AppError('validation_error', 'Invalid from or to');

      const bankId = req.authUser!.bankId!;
      const { from, to } = q.data;
      if (from || to) return periodCompliance(bankId, from, to);

      const { rows } = await pool.query<{
        id: string;
        site_code: string;
        name: string;
        observation_at: Date | null;
      }>(
        `SELECT a.id, a.site_code, a.name, w.observation_at
         FROM atms a
         LEFT JOIN wait_snapshots w ON w.atm_id = a.id
         WHERE a.bank_id = $1 AND a.retired_at IS NULL
         ORDER BY a.name`,
        [bankId],
      );

      return {
        sites: rows.map((r) => {
          const freshness = freshnessFromObservationAt(r.observation_at);
          let compliance: 'ok' | 'overdue' | 'missing' | 'stale' = 'ok';
          if (!r.observation_at) compliance = 'missing';
          else if (freshness === 'stale') compliance = 'stale';
          else if (freshness === 'aging') compliance = 'overdue';
          return {
            atmId: r.id,
            siteCode: r.site_code,
            name: r.name,
            compliance,
            lastObservationAt: r.observation_at
              ? r.observation_at.toISOString()
              : null,
          };
        }),
      };
    },
  );
}
