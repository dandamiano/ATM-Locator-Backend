/**
 * @module auth/sessions
 * @layer service
 * @description Signed-in sessions of bank and platform staff. Every access token names its session,
 * so a session that is signed out stops its token at once, before the token expires.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { pool, type DbClient } from '../db/pool.js';
import { AppError } from '../http/errors.js';

/** last_seen_at is written at most this often, so that not every request writes. */
const TOUCH_AFTER_SEC = 60;

export async function createSession(db: DbClient, userId: string, req: FastifyRequest) {
  const id = randomUUID();
  const agent = req.headers['user-agent'];
  await db.query(
    `INSERT INTO user_sessions (id, user_id, expires_at, user_agent, ip)
     VALUES ($1, $2, now() + $3 * interval '1 second', $4, $5)`,
    [id, userId, config.jwtExpiresSec, typeof agent === 'string' ? agent.slice(0, 300) : null, req.ip],
  );
  return id;
}

/** Throws unless the session is still open. */
export async function assertSessionActive(userId: string, sessionId: string | undefined) {
  if (!sessionId) {
    throw new AppError('unauthorized', 'Please sign in again');
  }
  const { rows } = await pool.query<{ open: boolean; stale: boolean }>(
    `SELECT revoked_at IS NULL AND expires_at > now() AS open,
            last_seen_at < now() - $3 * interval '1 second' AS stale
     FROM user_sessions WHERE id = $1 AND user_id = $2`,
    [sessionId, userId, TOUCH_AFTER_SEC],
  );
  if (!rows[0]?.open) {
    throw new AppError('unauthorized', 'You were signed out. Please sign in again.');
  }
  if (rows[0].stale) {
    await pool.query(`UPDATE user_sessions SET last_seen_at = now() WHERE id = $1`, [sessionId]);
  }
}

export async function listSessions(userId: string, currentId: string | undefined) {
  const { rows } = await pool.query<{
    id: string;
    created_at: Date;
    last_seen_at: Date;
    user_agent: string | null;
    ip: string | null;
  }>(
    `SELECT id, created_at, last_seen_at, user_agent, ip
     FROM user_sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
     ORDER BY last_seen_at DESC`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    userAgent: row.user_agent,
    ip: row.ip,
    current: row.id === currentId,
  }));
}

export async function revokeSession(db: DbClient, userId: string, sessionId: string) {
  const { rowCount } = await db.query(
    `UPDATE user_sessions SET revoked_at = now()
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [sessionId, userId],
  );
  return (rowCount ?? 0) > 0;
}

/** Ends every session of the user, except `keepId` if given. Returns how many ended. */
export async function revokeSessions(db: DbClient, userId: string, keepId?: string) {
  const { rowCount } = await db.query(
    `UPDATE user_sessions SET revoked_at = now()
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
       AND ($2::uuid IS NULL OR id <> $2)`,
    [userId, keepId ?? null],
  );
  return rowCount ?? 0;
}
