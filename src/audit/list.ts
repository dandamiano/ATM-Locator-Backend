/**
 * @module audit/list
 * @layer service
 * @description Pages of the audit log, newest first, with the names of the people and records.
 * The platform sees every bank; a bank sees only its own events.
 */

import { z } from 'zod';
import { pool } from '../db/pool.js';
import { loadEntityNames } from './names.js';

/** Filters from the query string; the bank is added by the route. */
export const AuditQuery = z.object({
  action: z.string().max(100).optional(),
  actor: z.string().trim().max(200).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

export type AuditFilter = z.infer<typeof AuditQuery> & { bankId?: string };

export async function listAudit(filter: AuditFilter) {
  const params: unknown[] = [];
  const where: string[] = ['1=1'];
  if (filter.bankId) {
    params.push(filter.bankId);
    where.push(`bank_id = $${params.length}`);
  }
  if (filter.action) {
    params.push(filter.action);
    where.push(`action = $${params.length}`);
  }
  if (filter.actor) {
    // Typed by a person, so % and _ are ordinary characters.
    params.push(`%${filter.actor.replace(/[\\%_]/g, '\\$&')}%`);
    where.push(
      `actor_user_id IN (
         SELECT id FROM users
         WHERE display_name ILIKE $${params.length} OR email::text ILIKE $${params.length}
       )`,
    );
  }
  if (filter.from) {
    params.push(filter.from);
    where.push(`at >= $${params.length}`);
  }
  if (filter.to) {
    params.push(filter.to);
    where.push(`at <= $${params.length}`);
  }
  const whereSql = where.join(' AND ');
  const count = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM audit_events WHERE ${whereSql}`,
    params,
  );
  const total = Number(count.rows[0]?.c ?? 0);
  params.push(filter.pageSize, (filter.page - 1) * filter.pageSize);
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
    page: filter.page,
    pageSize: filter.pageSize,
    total,
  };
}
