/**
 * @module db/queries/atms
 * @layer query
 * @description Typed SQL accessors for ATM rows, services, and card brands.
 */

import { randomUUID } from 'node:crypto';
import type { DbClient } from '../pool.js';
import { config } from '../../config.js';
import {
  waitSummaryFromRow,
  type WaitSnapshot,
} from '../../wait/engine.js';

export type BankAtmRow = {
  id: string;
  site_code: string;
  name: string;
  region: string;
  district: string;
  town: string;
  directions_hint: string | null;
  lat: number;
  lng: number;
  hours_json: unknown;
  status: string;
  active_lanes: number;
  retired_at: Date | null;
  wait_q: number | null;
  wait_t: number | null;
  wait_w: string | number | null;
  wait_congestion: string | null;
  wait_source: string | null;
  wait_computed_at: Date | null;
  wait_observation_at: Date | null;
  wait_freshness: string | null;
  services: Record<string, boolean>;
  card_brands: Record<string, boolean>;
  status_since: Date | null;
};

/** Shared SELECT for bank ATM views (includes wait snapshot join). */
export const BANK_ATM_SELECT = `
  SELECT a.id, a.site_code, a.name, a.region, a.district, a.town, a.directions_hint,
         a.lat, a.lng, a.hours_json, a.status, a.active_lanes, a.retired_at,
         w.q AS wait_q, w.t_seconds AS wait_t, w.w_minutes AS wait_w,
         w.congestion AS wait_congestion, w.source AS wait_source,
         w.computed_at AS wait_computed_at, w.observation_at AS wait_observation_at,
         w.freshness AS wait_freshness,
         COALESCE((
           SELECT jsonb_object_agg(s.service_code, s.available)
           FROM atm_services s WHERE s.atm_id = a.id
         ), '{}') AS services,
         COALESCE((
           SELECT jsonb_object_agg(c.brand_code, c.supported)
           FROM atm_card_brands c WHERE c.atm_id = a.id
         ), '{}') AS card_brands,
         (SELECT h.started_at FROM atm_status_history h
          WHERE h.atm_id = a.id AND h.ended_at IS NULL) AS status_since
  FROM atms a
  LEFT JOIN wait_snapshots w ON w.atm_id = a.id
`;

/** Shared column list for public ATM list/detail (joins bank + wait). */
export const PUBLIC_ATM_SELECT_COLS = `
  a.id, a.name, b.name AS bank_name, b.logo_object_key,
  a.region, a.district, a.town, a.directions_hint, a.lat, a.lng, a.hours_json, a.status,
  COALESCE((
    SELECT array_agg(s.service_code ORDER BY s.service_code)
    FROM atm_services s WHERE s.atm_id = a.id AND s.available = true
  ), '{}') AS services,
  COALESCE((
    SELECT array_agg(c.brand_code ORDER BY c.brand_code)
    FROM atm_card_brands c WHERE c.atm_id = a.id AND c.supported = true
  ), '{}') AS card_brands,
  w.q AS wait_q, w.t_seconds AS wait_t, w.w_minutes AS wait_w,
  w.congestion AS wait_congestion, w.source AS wait_source,
  w.computed_at AS wait_computed_at, w.observation_at AS wait_observation_at,
  (
    SELECT json_build_object(
      'startsAt', to_char(m.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'endsAt', to_char(m.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    FROM atm_maintenance m
    WHERE m.atm_id = a.id AND m.cancelled_at IS NULL AND m.finished_at IS NULL
      AND m.starts_at < now() + interval '7 days'
    ORDER BY m.starts_at
    LIMIT 1
  ) AS planned_maintenance
`;

export async function replaceServices(
  db: DbClient,
  atmId: string,
  services: Record<string, boolean>,
) {
  await db.query(`DELETE FROM atm_services WHERE atm_id = $1`, [atmId]);
  for (const [code, available] of Object.entries(services)) {
    await db.query(
      `INSERT INTO atm_services (atm_id, service_code, available) VALUES ($1,$2,$3)`,
      [atmId, code, available],
    );
  }
}

export async function replaceBrands(
  db: DbClient,
  atmId: string,
  brands: Record<string, boolean>,
) {
  await db.query(`DELETE FROM atm_card_brands WHERE atm_id = $1`, [atmId]);
  for (const [code, supported] of Object.entries(brands)) {
    await db.query(
      `INSERT INTO atm_card_brands (atm_id, brand_code, supported) VALUES ($1,$2,$3)`,
      [atmId, code, supported],
    );
  }
}

function hoursSummary(hoursJson: unknown): string | null {
  if (hoursJson == null) return null;
  if (typeof hoursJson === 'string') return hoursJson;
  if (typeof hoursJson === 'object' && hoursJson !== null && 'summary' in hoursJson) {
    const s = (hoursJson as { summary?: unknown }).summary;
    return typeof s === 'string' ? s : null;
  }
  return JSON.stringify(hoursJson);
}

export function toBankAtmDto(row: BankAtmRow) {
  let wait: WaitSnapshot | undefined;
  if (row.wait_computed_at != null && row.wait_q != null) {
    wait = waitSummaryFromRow({
      atm_id: row.id,
      q: row.wait_q,
      t_seconds: row.wait_t ?? config.waitDefaultTSec,
      w_minutes: row.wait_w ?? 0,
      congestion: (row.wait_congestion ?? 'low') as 'low' | 'moderate' | 'high',
      source: row.wait_source ?? 'human_report',
      computed_at: row.wait_computed_at,
      observation_at: row.wait_observation_at,
    });
  }

  return {
    id: row.id,
    siteCode: row.site_code,
    name: row.name,
    region: row.region,
    district: row.district,
    town: row.town,
    /** How to find it on the spot, e.g. "Inside Shoprite, next to the entrance". */
    directionsHint: row.directions_hint,
    lat: row.lat,
    lng: row.lng,
    hours: hoursSummary(row.hours_json),
    status: row.status,
    /** When the ATM got its current status; null if that was before records began. */
    statusSince: row.status_since ? row.status_since.toISOString() : null,
    activeLanes: row.active_lanes,
    services: row.services,
    cardBrands: row.card_brands,
    retiredAt: row.retired_at ? row.retired_at.toISOString() : null,
    wait: wait
      ? {
          queueCount: wait.queueCount,
          waitMinutes: wait.waitMinutes,
          congestion: wait.congestion,
          freshness: wait.freshness,
          sourceType: wait.sourceType,
          computedAt: wait.computedAt,
          observationAt: wait.observationAt,
        }
      : undefined,
  };
}

export async function insertAtm(
  db: DbClient,
  input: {
    bankId: string;
    siteCode: string;
    name: string;
    region: string;
    district: string;
    town: string;
    directionsHint?: string;
    lat: number;
    lng: number;
    status: string;
    hours?: string;
    activeLanes: number;
    services?: Record<string, boolean>;
    cardBrands?: Record<string, boolean>;
  },
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO atms (
       id, bank_id, site_code, name, region, district, town, lat, lng, status, hours_json, active_lanes,
       directions_hint
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      input.bankId,
      input.siteCode.toUpperCase(),
      input.name,
      input.region,
      input.district,
      input.town,
      input.lat,
      input.lng,
      input.status,
      input.hours ? JSON.stringify({ summary: input.hours }) : null,
      input.activeLanes,
      input.directionsHint || null,
    ],
  );
  if (input.services) await replaceServices(db, id, input.services);
  if (input.cardBrands) await replaceBrands(db, id, input.cardBrands);
  return id;
}

export async function getBankAtm(
  db: DbClient,
  atmId: string,
  bankId?: string,
): Promise<BankAtmRow | null> {
  const params: unknown[] = [atmId];
  let sql = `${BANK_ATM_SELECT} WHERE a.id = $1`;
  if (bankId) {
    params.push(bankId);
    sql += ` AND a.bank_id = $2`;
  }
  const { rows } = await db.query<BankAtmRow>(sql, params);
  return rows[0] ?? null;
}
