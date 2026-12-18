/**
 * @module services/atms
 * @layer service
 * @description Bank ATM create/update/retire and QR payload helpers.
 */

import { diffFields } from '../audit/diff.js';
import { noteStatusChange } from '../atms/history.js';
import { writeAudit } from '../audit/log.js';
import type { Role } from '../auth/jwt.js';
import { AppError } from '../http/errors.js';
import { pool, withTransaction } from '../db/pool.js';
import {
  BANK_ATM_SELECT,
  getBankAtm,
  insertAtm,
  replaceBrands,
  replaceServices,
  toBankAtmDto,
  type BankAtmRow,
} from '../db/queries/atms.js';

export async function listBankAtms(input: {
  bankId: string;
  status?: string;
  page: number;
  pageSize: number;
}) {
  const params: unknown[] = [input.bankId];
  let where = `a.bank_id = $1`;
  if (input.status) {
    params.push(input.status);
    where += ` AND a.status = $${params.length}`;
  }
  const count = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM atms a WHERE ${where}`,
    params,
  );
  const total = Number(count.rows[0]?.c ?? 0);
  params.push(input.pageSize, (input.page - 1) * input.pageSize);
  const { rows } = await pool.query<BankAtmRow>(
    `${BANK_ATM_SELECT} WHERE ${where} ORDER BY a.name, a.id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return {
    items: rows.map(toBankAtmDto),
    page: input.page,
    pageSize: input.pageSize,
    total,
  };
}

export async function getOwnedAtm(bankId: string, atmId: string) {
  const row = await getBankAtm(pool, atmId, bankId);
  if (!row) throw new AppError('not_found', 'ATM not found');
  return toBankAtmDto(row);
}

/** Creates ATM + optional services/brands in one transaction. */
export async function createAtm(
  bankId: string,
  actorUserId: string,
  body: {
    siteCode: string;
    name: string;
    region: string;
    district: string;
    town: string;
    directionsHint?: string;
    lat: number;
    lng: number;
    hours?: string;
    status: string;
    activeLanes: number;
    services?: Record<string, boolean>;
    cardBrands?: Record<string, boolean>;
  },
) {
  return withTransaction(async (tx) => {
    const id = await insertAtm(tx, { bankId, ...body });
    const created = toBankAtmDto((await getBankAtm(tx, id))!);
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'atm.created',
      entityType: 'atm',
      entityId: id,
      meta: { siteCode: created.siteCode },
    });
    return created;
  });
}

export async function patchAtm(input: {
  bankId: string;
  actorUserId: string;
  atmId: string;
  role: Role;
  body: {
    name?: string;
    region?: string;
    district?: string;
    town?: string;
    /** An empty text removes the hint. */
    directionsHint?: string;
    lat?: number;
    lng?: number;
    hours?: string;
    status?: string;
    /** Why the status changed, e.g. "Card reader jammed". Kept only with a status change. */
    statusNote?: string;
    activeLanes?: number;
    services?: Record<string, boolean>;
    cardBrands?: Record<string, boolean>;
  };
}) {
  const existing = await getBankAtm(pool, input.atmId, input.bankId);
  if (!existing) throw new AppError('not_found', 'ATM not found');

  if (input.role === 'bank_operator') {
    const forbidden = [
      'name',
      'region',
      'district',
      'town',
      'directionsHint',
      'lat',
      'lng',
      'hours',
    ] as const;
    for (const k of forbidden) {
      if (input.body[k] !== undefined) {
        throw new AppError('forbidden', 'Operator cannot edit ATM master data');
      }
    }
  }

  return withTransaction(async (tx) => {
    const sets: string[] = [`updated_at = now()`];
    const params: unknown[] = [];
    const push = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    const b = input.body;
    if (b.name != null) push('name', b.name);
    if (b.region != null) push('region', b.region);
    if (b.district != null) push('district', b.district);
    if (b.town != null) push('town', b.town);
    if (b.directionsHint != null) push('directions_hint', b.directionsHint.trim() || null);
    if (b.lat != null) push('lat', b.lat);
    if (b.lng != null) push('lng', b.lng);
    if (b.hours != null) push('hours_json', JSON.stringify({ summary: b.hours }));
    if (b.status != null) push('status', b.status);
    if (b.activeLanes != null) push('active_lanes', b.activeLanes);

    params.push(input.atmId, input.bankId);
    await tx.query(
      `UPDATE atms SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND bank_id = $${params.length}`,
      params,
    );
    if (b.services) await replaceServices(tx, input.atmId, b.services);
    if (b.cardBrands) await replaceBrands(tx, input.atmId, b.cardBrands);

    const updated = toBankAtmDto((await getBankAtm(tx, input.atmId))!);
    const changes = diffFields(
      toBankAtmDto(existing),
      updated,
      Object.keys(b).filter((key) => key !== 'statusNote'),
    );
    const note = changes.status ? b.statusNote?.trim() || undefined : undefined;
    if (changes.status) await noteStatusChange(tx, [input.atmId], input.actorUserId, note);
    if (Object.keys(changes).length > 0) {
      await writeAudit(tx, {
        actorUserId: input.actorUserId,
        bankId: input.bankId,
        action: 'atm.updated',
        entityType: 'atm',
        entityId: input.atmId,
        meta: { changes, ...(note && { note }) },
      });
    }
    return updated;
  });
}

export async function retireAtm(bankId: string, actorUserId: string, atmId: string) {
  await withTransaction(async (tx) => {
    const res = await tx.query(
      `UPDATE atms SET retired_at = now(), updated_at = now()
       WHERE id = $1 AND bank_id = $2 AND retired_at IS NULL`,
      [atmId, bankId],
    );
    if ((res.rowCount ?? 0) === 0) throw new AppError('not_found', 'ATM not found');
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'atm.retired',
      entityType: 'atm',
      entityId: atmId,
    });
  });
}

export async function getAtmQrMeta(bankId: string, atmId: string) {
  const { rows } = await pool.query<{
    site_code: string;
    name: string;
    bank_name: string;
  }>(
    `SELECT a.site_code, a.name, b.name AS bank_name
     FROM atms a JOIN banks b ON b.id = a.bank_id
     WHERE a.id = $1 AND a.bank_id = $2`,
    [atmId, bankId],
  );
  if (!rows[0]) throw new AppError('not_found', 'ATM not found');
  return rows[0];
}

export const MAX_BULK_ATMS = 200;

/**
 * Gives many ATMs one status at once. Each ATM that changes is logged as its own change, as if it
 * were edited on its own; ATMs that already have the status are left alone.
 */
export async function setStatuses(
  bankId: string,
  actorUserId: string,
  atmIds: string[],
  status: string,
  note?: string,
) {
  const reason = note?.trim() || undefined;
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM atms
       WHERE bank_id = $1 AND id = ANY($2::uuid[]) AND retired_at IS NULL
       FOR UPDATE`,
      [bankId, atmIds],
    );
    if (rows.length !== new Set(atmIds).size) {
      throw new AppError('not_found', 'Some of these ATMs were not found. Reload and try again.');
    }
    const changing = rows.filter((row) => row.status !== status);
    if (changing.length > 0) {
      await tx.query(
        `UPDATE atms SET status = $2, updated_at = now() WHERE id = ANY($1::uuid[])`,
        [changing.map((row) => row.id), status],
      );
      await noteStatusChange(
        tx,
        changing.map((row) => row.id),
        actorUserId,
        reason,
      );
    }
    for (const row of changing) {
      await writeAudit(tx, {
        actorUserId,
        bankId,
        action: 'atm.updated',
        entityType: 'atm',
        entityId: row.id,
        meta: {
          changes: { status: { from: row.status, to: status } },
          bulk: true,
          ...(reason && { note: reason }),
        },
      });
    }
    return { updated: changing.length, unchanged: rows.length - changing.length };
  });
}

export const MAX_IMPORT_ROWS = 1000;

export type ImportAtm = {
  siteCode: string;
  name: string;
  region: string;
  district: string;
  town: string;
  directionsHint?: string;
  lat: number;
  lng: number;
  hours?: string;
  status: string;
  activeLanes: number;
};

export type ImportIssue = { index: number; field: string; message: string };

/**
 * Adds many ATMs at once, e.g. from a spreadsheet: all of them, or none when any row has a problem.
 * `issues` name the row by its index in `atms`. With `dryRun`, only checks.
 */
export async function importAtms(
  bankId: string,
  actorUserId: string,
  atms: ImportAtm[],
  dryRun: boolean,
) {
  const issues: ImportIssue[] = [];
  const seen = new Map<string, number>();
  atms.forEach((atm, index) => {
    const code = atm.siteCode.toUpperCase();
    if (seen.has(code)) {
      issues.push({ index, field: 'siteCode', message: 'Same site code as an earlier row' });
    } else {
      seen.set(code, index);
    }
  });
  // Site codes are unique across all banks, since reporters check in with them.
  const { rows } = await pool.query<{ code: string; own: boolean }>(
    `SELECT upper(site_code) AS code, bank_id = $2 AS own FROM atms WHERE upper(site_code) = ANY($1)`,
    [[...seen.keys()], bankId],
  );
  for (const row of rows) {
    issues.push({
      index: seen.get(row.code)!,
      field: 'siteCode',
      message: row.own ? 'Your bank already has an ATM with this site code' : 'This site code is already in use',
    });
  }
  issues.sort((a, b) => a.index - b.index);
  if (issues.length > 0) {
    throw new AppError('validation_error', 'Some rows have problems. Nothing was imported.', {
      issues,
    });
  }
  if (dryRun) return { created: 0, valid: atms.length };

  return withTransaction(async (tx) => {
    for (const atm of atms) await insertAtm(tx, { bankId, ...atm });
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'atm.imported',
      entityType: 'atm',
      meta: { count: atms.length },
    });
    return { created: atms.length, valid: atms.length };
  });
}
