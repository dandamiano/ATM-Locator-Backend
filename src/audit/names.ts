/**
 * @module audit/names
 * @layer query
 * @description Display names for the people and records an audit page refers to.
 */

import type { DbClient } from '../db/pool.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function loadEntityNames(
  db: DbClient,
  ids: Array<string | null>,
): Promise<Map<string | null, string>> {
  // entity_id is free text, e.g. a client key for rate limit events.
  const uuids = [...new Set(ids.filter((id): id is string => id !== null && UUID.test(id)))];
  if (uuids.length === 0) return new Map();

  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT id, display_name AS name FROM users WHERE id = ANY($1::uuid[])
     UNION ALL SELECT id, name FROM atms WHERE id = ANY($1::uuid[])
     UNION ALL SELECT id, name FROM banks WHERE id = ANY($1::uuid[])
     UNION ALL SELECT id, COALESCE(label, key_prefix) FROM api_credentials
       WHERE id = ANY($1::uuid[])`,
    [uuids],
  );
  return new Map(rows.map((row) => [row.id, row.name]));
}
