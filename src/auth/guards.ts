/**
 * @module auth/guards
 * @layer http
 * @description Auth preHandlers: JWT, reporter session, API key, RBAC.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { pool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { assertBankAccess } from '../tenancy/assert.js';
import { sha256Hex } from './crypto.js';
import { verifyAccessToken, type AuthUser, type Role } from './jwt.js';
import { assertSessionActive } from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
    reporterSession?: {
      id: string;
      userId: string;
      atmId: string;
      expiresAt: Date;
      gpsWarn: boolean;
    };
    apiKeyBank?: {
      credentialId: string;
      bankId: string;
      scopes: string[];
    };
  }
}

function bearerToken(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice('Bearer '.length).trim() || null;
}

export async function requireJwt(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const token = bearerToken(req);
  if (!token) throw new AppError('unauthorized', 'Missing bearer token');
  const user = verifyAccessToken(token);
  await assertSessionActive(user.id, user.sessionId);
  req.authUser = user;
}

export function requireRoles(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.authUser) throw new AppError('unauthorized', 'Authentication required');
    if (!roles.includes(req.authUser.role)) {
      throw new AppError('forbidden', 'Insufficient role');
    }
  };
}

export async function requireBankTenant(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  if (!req.authUser) throw new AppError('unauthorized', 'Authentication required');
  const bankRoles: Role[] = ['bank_admin', 'bank_operator', 'queue_reporter'];
  if (bankRoles.includes(req.authUser.role) && !req.authUser.bankId) {
    throw new AppError('forbidden', 'Bank tenancy required');
  }
  if (!req.authUser.bankId) return;

  // JWTs outlive a suspension, a deactivation or a password reset, so all are checked every time.
  const { rows } = await pool.query<{
    user_status: string;
    bank_status: string;
    must_change_password: boolean;
  }>(
    `SELECT u.status AS user_status, b.status AS bank_status, u.must_change_password
     FROM users u JOIN banks b ON b.id = u.bank_id
     WHERE u.id = $1 AND u.bank_id = $2`,
    [req.authUser.id, req.authUser.bankId],
  );
  if (rows[0]?.user_status !== 'active') {
    throw new AppError('unauthorized', 'This account is no longer active');
  }
  assertBankActive(rows[0].bank_status);
  if (rows[0].must_change_password) {
    throw new AppError('forbidden', 'Choose your own password before you continue', {
      reason: 'password_change_required',
    });
  }
}

/** Suspending a bank blocks its staff, its reporters and its API keys. */
export function assertBankActive(status: string | null): void {
  if (status === 'suspended') {
    throw new AppError(
      'forbidden',
      "Your bank's access is suspended. Contact the platform team.",
    );
  }
}

export async function requireReporterSession(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const token = bearerToken(req);
  if (!token) throw new AppError('unauthorized', 'Missing reporter session');
  const hash = sha256Hex(token);
  const { rows } = await pool.query<{
    id: string;
    user_id: string;
    atm_id: string;
    expires_at: Date;
    gps_warn: boolean;
    bank_status: string;
  }>(
    `SELECT s.id, s.user_id, s.atm_id, s.expires_at, s.gps_warn, b.status AS bank_status
     FROM reporter_sessions s
     JOIN atms a ON a.id = s.atm_id
     JOIN banks b ON b.id = a.bank_id
     WHERE s.token_hash = $1`,
    [hash],
  );
  const row = rows[0];
  if (!row || row.expires_at.getTime() <= Date.now()) {
    throw new AppError('unauthorized', 'Invalid or expired reporter session');
  }
  assertBankActive(row.bank_status);
  req.reporterSession = {
    id: row.id,
    userId: row.user_id,
    atmId: row.atm_id,
    expiresAt: row.expires_at,
    gpsWarn: row.gps_warn,
  };
}

export async function requireApiKey(
  req: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const key = req.headers['x-api-key'];
  if (typeof key !== 'string' || !key.trim()) {
    throw new AppError('unauthorized', 'Missing API key');
  }
  const hash = sha256Hex(key.trim());
  const { rows } = await pool.query<{
    id: string;
    bank_id: string;
    scopes: string[];
    revoked_at: Date | null;
    bank_status: string;
  }>(
    `SELECT k.id, k.bank_id, k.scopes, k.revoked_at, b.status AS bank_status
     FROM api_credentials k
     JOIN banks b ON b.id = k.bank_id
     WHERE k.key_hash = $1`,
    [hash],
  );
  const row = rows[0];
  if (!row || row.revoked_at) {
    throw new AppError('unauthorized', 'Invalid API key');
  }
  assertBankActive(row.bank_status);
  // At most once a minute, so that a busy integration does not write on every call.
  await pool.query(
    `UPDATE api_credentials SET last_used_at = now()
     WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [row.id],
  );
  req.apiKeyBank = {
    credentialId: row.id,
    bankId: row.bank_id,
    scopes: row.scopes,
  };
}

export function assertTenantOwnsBank(req: FastifyRequest, bankId: string) {
  if (!req.authUser) throw new AppError('unauthorized', 'Authentication required');
  assertBankAccess(req.authUser, bankId);
}
