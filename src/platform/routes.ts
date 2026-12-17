import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { requireJwt, requireRoles } from '../auth/guards.js';
import { config } from '../config.js';
import { diffFields } from '../audit/diff.js';
import { writeAudit } from '../audit/log.js';
import { loadEntityNames } from '../audit/names.js';
import { errorRateLastHour } from '../http/error-rate.js';
import { addBankAdmin, createBank, logoUrl } from '../services/banks.js';
import { MIN_PASSWORD_LENGTH } from '../services/users.js';

const newAdminSchema = z.object({
  email: z.string().email(),
  displayName: z.string().min(1).optional(),
  password: z.string().min(MIN_PASSWORD_LENGTH),
});

export async function platformRoutes(app: FastifyInstance) {
  const platformAuth = [
    requireJwt,
    requireRoles('platform_admin', 'platform_analyst'),
  ];
  const adminOnly = [requireJwt, requireRoles('platform_admin')];

  app.get('/platform/banks', { preHandler: platformAuth }, async () => {
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.slug, b.status, b.logo_object_key, b.brand_color, b.created_at,
              COUNT(u.id)::int AS admin_count
       FROM banks b
       LEFT JOIN users u
         ON u.bank_id = b.id AND u.role = 'bank_admin' AND u.status = 'active'
       GROUP BY b.id
       ORDER BY b.name`,
    );
    return {
      banks: rows.map((b) => ({
        id: b.id,
        name: b.name,
        slug: b.slug,
        status: b.status,
        logoUrl: logoUrl(b.logo_object_key),
        brandColor: b.brand_color,
        adminCount: b.admin_count,
        createdAt: b.created_at.toISOString(),
      })),
    };
  });

  app.post('/platform/banks', { preHandler: adminOnly }, async (req, reply) => {
    const body = z
      .object({
        name: z.string().min(1),
        slug: z.string().regex(/^[a-z0-9-]+$/),
        admin: newAdminSchema.optional(),
      })
      .safeParse(req.body);
    if (!body.success) {
      throw new AppError('validation_error', 'Invalid bank payload');
    }
    const created = await createBank(req.authUser!.id, body.data);
    reply.code(201);
    return created;
  });

  app.post(
    '/platform/banks/:bankId/admins',
    { preHandler: adminOnly },
    async (req, reply) => {
      const params = z.object({ bankId: z.string().uuid() }).safeParse(req.params);
      if (!params.success) throw new AppError('not_found', 'Bank not found');
      const body = newAdminSchema.safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Invalid administrator payload', {
          issues: body.error.issues,
        });
      }
      const created = await addBankAdmin(params.data.bankId, req.authUser!.id, body.data);
      reply.code(201);
      return created;
    },
  );

  app.patch(
    '/platform/banks/:bankId',
    { preHandler: adminOnly },
    async (req) => {
      const { bankId } = req.params as { bankId: string };
      const body = z
        .object({
          name: z.string().optional(),
          status: z.enum(['active', 'suspended']).optional(),
        })
        .safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', 'Invalid patch');

      const sets: string[] = [];
      const params: unknown[] = [];
      if (body.data.name != null) {
        params.push(body.data.name);
        sets.push(`name = $${params.length}`);
      }
      if (body.data.status != null) {
        params.push(body.data.status);
        sets.push(`status = $${params.length}`);
      }
      if (!sets.length) throw new AppError('validation_error', 'No changes');
      params.push(bankId);
      const b = await withTransaction(async (tx) => {
        const before = await tx.query(
          `SELECT name, status FROM banks WHERE id = $1 FOR UPDATE`,
          [bankId],
        );
        if (!before.rows[0]) throw new AppError('not_found', 'Bank not found');
        const res = await tx.query(
          `UPDATE banks SET ${sets.join(', ')} WHERE id = $${params.length}
           RETURNING id, name, slug, status, created_at`,
          params,
        );
        const changes = diffFields(before.rows[0], res.rows[0], ['name', 'status']);
        if (Object.keys(changes).length > 0) {
          await writeAudit(tx, {
            actorUserId: req.authUser!.id,
            bankId,
            action: 'bank.updated',
            entityType: 'bank',
            entityId: bankId,
            meta: { changes },
          });
        }
        return res.rows[0];
      });
      return {
        id: b.id,
        name: b.name,
        slug: b.slug,
        status: b.status,
        createdAt: b.created_at.toISOString(),
      };
    },
  );

  app.get('/platform/dashboard', { preHandler: platformAuth }, async () => {
    const banks = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM banks`,
    );
    const atms = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM atms WHERE retired_at IS NULL`,
    );
    const byStatusRows = await pool.query<{ status: string; c: string }>(
      `SELECT status, COUNT(*)::text AS c FROM atms WHERE retired_at IS NULL GROUP BY status`,
    );
    const byStatus: Record<string, number> = {};
    for (const r of byStatusRows.rows) byStatus[r.status] = Number(r.c);

    const stale = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM atms a
       LEFT JOIN wait_snapshots w ON w.atm_id = a.id
       WHERE a.retired_at IS NULL
         AND (
           w.observation_at IS NULL
           OR w.observation_at < now() - ($1 || ' seconds')::interval
         )`,
      [String(config.waitAgingSec)],
    );
    const qEvents = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM queue_observations
       WHERE created_at > now() - interval '1 hour'`,
    );

    const perBank = await pool.query<{
      id: string;
      name: string;
      atm_count: number;
      operational_count: number;
    }>(
      `SELECT b.id, b.name, COUNT(a.id)::int AS atm_count,
              COUNT(a.id) FILTER (WHERE a.status = 'operational')::int AS operational_count
       FROM banks b
       JOIN atms a ON a.bank_id = b.id AND a.retired_at IS NULL
       WHERE b.status = 'active'
       GROUP BY b.id ORDER BY b.name`,
    );

    return {
      banks: perBank.rows.map((r) => ({
        id: r.id,
        name: r.name,
        atmCount: r.atm_count,
        operationalCount: r.operational_count,
      })),
      bankCount: Number(banks.rows[0]?.c ?? 0),
      atmCount: Number(atms.rows[0]?.c ?? 0),
      byStatus,
      staleAtmCount: Number(stale.rows[0]?.c ?? 0),
      queueEventsLastHour: Number(qEvents.rows[0]?.c ?? 0),
      apiErrorRate: errorRateLastHour(),
    };
  });

  app.get('/platform/audit', { preHandler: adminOnly }, async (req) => {
    const q = z
      .object({
        bankId: z.string().uuid().optional(),
        action: z.string().max(100).optional(),
        actor: z.string().trim().max(200).optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(50),
      })
      .parse(req.query);

    const params: unknown[] = [];
    const where: string[] = ['1=1'];
    if (q.bankId) {
      params.push(q.bankId);
      where.push(`bank_id = $${params.length}`);
    }
    if (q.action) {
      params.push(q.action);
      where.push(`action = $${params.length}`);
    }
    if (q.actor) {
      // Typed by a person, so % and _ are ordinary characters.
      params.push(`%${q.actor.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(
        `actor_user_id IN (
           SELECT id FROM users
           WHERE display_name ILIKE $${params.length} OR email::text ILIKE $${params.length}
         )`,
      );
    }
    if (q.from) {
      params.push(q.from);
      where.push(`at >= $${params.length}`);
    }
    if (q.to) {
      params.push(q.to);
      where.push(`at <= $${params.length}`);
    }
    const whereSql = where.join(' AND ');
    const count = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM audit_events WHERE ${whereSql}`,
      params,
    );
    const total = Number(count.rows[0]?.c ?? 0);
    params.push(q.pageSize, (q.page - 1) * q.pageSize);
    const { rows } = await pool.query(
      `SELECT id, at, actor_user_id, bank_id, action, entity_type, entity_id, meta_json
       FROM audit_events
       WHERE ${whereSql}
       ORDER BY at DESC, id
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    const names = await loadEntityNames(
      pool,
      rows.flatMap((r) => [r.actor_user_id, r.entity_id]),
    );

    return {
      items: rows.map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        actorUserId: r.actor_user_id,
        actorName: names.get(r.actor_user_id) ?? null,
        entityName: names.get(r.entity_id) ?? null,
        bankId: r.bank_id,
        action: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        meta: r.meta_json,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total,
    };
  });
}
