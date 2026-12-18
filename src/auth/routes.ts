/**
 * @module auth/routes
 * @layer http
 * @description Sign-in (password, then a code when the account has a second step), sessions,
 * the second step's setup, and reporter check-in.
 *
 * Each sign-in opens a session (auth/sessions.ts). Signing out ends it, so its token stops working
 * at once. After MAX_FAILED_LOGINS wrong passwords or codes in a row, the account is locked for
 * LOCK_MINUTES.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { randomToken, sha256Hex, verifySecret } from './crypto.js';
import { signAccessToken, signMfaToken, verifyMfaToken, type Role } from './jwt.js';
import { assertBankActive, requireJwt } from './guards.js';
import { createSession, listSessions, revokeSession, revokeSessions } from './sessions.js';
import {
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  normaliseRecoveryCode,
  openSecret,
  otpauthUrl,
  sealSecret,
} from './totp.js';
import { writeAudit } from '../audit/log.js';
import { config } from '../config.js';
import { haversineMeters } from '../geo/haversine.js';
import { MIN_PASSWORD_LENGTH, changeOwnPassword } from '../services/users.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

/** The name authenticator apps show next to the code. */
const MFA_ISSUER = 'ATM Locator';

type LoginRow = {
  id: string;
  role: Role;
  bank_id: string | null;
  display_name: string;
  email: string | null;
  employee_id: string | null;
  password_hash: string;
  status: string;
  bank_status: string | null;
  must_change_password: boolean;
  locked_until: Date | null;
  totp_secret: string | null;
  totp_last_step: string | null;
  recovery_codes: string[];
};

const LOGIN_SELECT = `
  SELECT u.id, u.role, u.bank_id, u.display_name, u.email, u.employee_id,
         u.password_hash, u.status, u.must_change_password, u.locked_until,
         u.totp_secret, u.totp_last_step, u.recovery_codes,
         b.status AS bank_status
  FROM users u
  LEFT JOIN banks b ON b.id = u.bank_id`;

function assertNotLocked(user: LoginRow) {
  if (user.locked_until && user.locked_until.getTime() > Date.now()) {
    const seconds = Math.ceil((user.locked_until.getTime() - Date.now()) / 1000);
    const minutes = Math.ceil(seconds / 60);
    throw new AppError(
      'rate_limited',
      `Too many wrong attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      { reason: 'account_locked' },
      seconds,
    );
  }
}

/** Counts a wrong password or code; locks the account at the limit. */
async function recordFailure(user: LoginRow, reason: string) {
  const { rows } = await pool.query<{ locked: boolean }>(
    `UPDATE users SET
       failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
       locked_until = CASE WHEN failed_logins + 1 >= $2
                           THEN now() + $3 * interval '1 minute' ELSE locked_until END
     WHERE id = $1
     RETURNING locked_until IS NOT NULL AND locked_until > now() AS locked`,
    [user.id, MAX_FAILED_LOGINS, LOCK_MINUTES],
  );
  await writeAudit(pool, {
    actorUserId: user.id,
    bankId: user.bank_id,
    action: 'auth.failure',
    entityType: 'user',
    entityId: user.id,
    meta: { reason },
  });
  if (rows[0]?.locked) {
    await writeAudit(pool, {
      actorUserId: user.id,
      bankId: user.bank_id,
      action: 'auth.locked',
      entityType: 'user',
      entityId: user.id,
      meta: { minutes: LOCK_MINUTES },
    });
  }
}

/** Opens a session and returns the token, once every step of the sign-in is done. */
async function completeLogin(user: LoginRow, req: FastifyRequest, meta?: Record<string, unknown>) {
  assertBankActive(user.bank_status);
  const sessionId = await withTransaction(async (tx) => {
    await tx.query(`UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [
      user.id,
    ]);
    const id = await createSession(tx, user.id, req);
    await writeAudit(tx, {
      actorUserId: user.id,
      bankId: user.bank_id,
      action: 'auth.login',
      entityType: 'user',
      entityId: user.id,
      ...(meta && { meta }),
    });
    return id;
  });
  const token = signAccessToken({
    id: user.id,
    role: user.role,
    bankId: user.bank_id,
    sessionId,
  });
  return {
    accessToken: token.accessToken,
    tokenType: 'Bearer' as const,
    expiresIn: token.expiresIn,
    user: {
      id: user.id,
      role: user.role,
      bankId: user.bank_id,
      displayName: user.display_name,
      email: user.email,
      employeeId: user.employee_id,
      mustChangePassword: user.must_change_password,
    },
  };
}

const passwordBody = z.object({ password: z.string().min(1) });

export async function authRoutes(app: FastifyInstance) {
  app.post('/auth/login', async (req) => {
    const body = z
      .object({
        email: z.string().email().optional(),
        employeeId: z.string().optional(),
        password: z.string().min(1),
      })
      .safeParse(req.body);
    if (!body.success || (!body.data.email && !body.data.employeeId)) {
      throw new AppError('validation_error', 'email or employeeId and password required');
    }

    const { rows } = await pool.query<LoginRow>(
      `${LOGIN_SELECT}
       WHERE ($1::text IS NOT NULL AND u.email = $1)
          OR ($2::text IS NOT NULL AND u.employee_id = $2)
       LIMIT 1`,
      [body.data.email ?? null, body.data.employeeId ?? null],
    );
    const user = rows[0];
    if (!user || user.status !== 'active') {
      await writeAudit(pool, {
        action: 'auth.failure',
        entityType: 'user',
        meta: { reason: 'not_found_or_disabled' },
      });
      throw new AppError('unauthorized', 'Invalid credentials');
    }
    assertNotLocked(user);
    if (!(await verifySecret(user.password_hash, body.data.password))) {
      await recordFailure(user, 'wrong_password');
      throw new AppError('unauthorized', 'Invalid credentials');
    }
    assertBankActive(user.bank_status);

    if (user.totp_secret) {
      return { mfaRequired: true as const, mfaToken: signMfaToken(user.id) };
    }
    return completeLogin(user, req);
  });

  // Second step: a code from the authenticator app, or one of the recovery codes.
  app.post('/auth/login/mfa', async (req) => {
    const body = z
      .object({ mfaToken: z.string().min(1), code: z.string().min(1).max(20) })
      .safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'mfaToken and code required');
    const userId = verifyMfaToken(body.data.mfaToken);

    const { rows } = await pool.query<LoginRow>(`${LOGIN_SELECT} WHERE u.id = $1`, [userId]);
    const user = rows[0];
    if (!user || user.status !== 'active' || !user.totp_secret) {
      throw new AppError('unauthorized', 'Please sign in again');
    }
    assertNotLocked(user);

    const code = body.data.code.trim();
    const lastStep = user.totp_last_step == null ? null : Number(user.totp_last_step);
    const step = matchTotp(openSecret(user.totp_secret), code, lastStep);
    if (step != null) {
      await pool.query(`UPDATE users SET totp_last_step = $2 WHERE id = $1`, [user.id, step]);
      return completeLogin(user, req);
    }

    const hash = sha256Hex(normaliseRecoveryCode(code));
    if (user.recovery_codes.includes(hash)) {
      await pool.query(
        `UPDATE users SET recovery_codes = array_remove(recovery_codes, $2) WHERE id = $1`,
        [user.id, hash],
      );
      return completeLogin(user, req, {
        recoveryCode: true,
        recoveryCodesLeft: user.recovery_codes.length - 1,
      });
    }

    await recordFailure(user, 'wrong_code');
    throw new AppError('validation_error', 'That code is not correct. Try the newest one.');
  });

  app.post('/auth/logout', { preHandler: [requireJwt] }, async (req, reply) => {
    const { id, sessionId } = req.authUser!;
    if (sessionId) await revokeSession(pool, id, sessionId);
    reply.code(204);
    return null;
  });

  app.post('/auth/password', { preHandler: [requireJwt] }, async (req, reply) => {
    const body = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(MIN_PASSWORD_LENGTH),
      })
      .safeParse(req.body);
    if (!body.success) {
      throw new AppError(
        'validation_error',
        `The new password needs at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }
    await changeOwnPassword(req.authUser!, body.data);
    // Whoever knew the old password is signed out everywhere else.
    await revokeSessions(pool, req.authUser!.id, req.authUser!.sessionId);
    reply.code(204);
    return null;
  });

  /** What the profile page shows: the second step and where the account is signed in. */
  app.get('/auth/security', { preHandler: [requireJwt] }, async (req) => {
    const { id, sessionId } = req.authUser!;
    const { rows } = await pool.query<{
      totp_enabled_at: Date | null;
      codes_left: number;
    }>(
      `SELECT totp_enabled_at, cardinality(recovery_codes) AS codes_left FROM users WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) throw new AppError('unauthorized', 'This account is no longer active');
    return {
      mfaEnabled: row.totp_enabled_at != null,
      mfaEnabledAt: row.totp_enabled_at?.toISOString() ?? null,
      recoveryCodesLeft: row.totp_enabled_at ? row.codes_left : 0,
      sessions: await listSessions(id, sessionId),
    };
  });

  app.delete('/auth/sessions/:sessionId', { preHandler: [requireJwt] }, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new AppError('not_found', 'Session not found');
    }
    if (!(await revokeSession(pool, req.authUser!.id, sessionId))) {
      throw new AppError('not_found', 'Session not found');
    }
    reply.code(204);
    return null;
  });

  app.post('/auth/sessions/sign-out-others', { preHandler: [requireJwt] }, async (req) => {
    const { id, bankId, sessionId } = req.authUser!;
    const count = await revokeSessions(pool, id, sessionId);
    await writeAudit(pool, {
      actorUserId: id,
      bankId,
      action: 'auth.signed_out_elsewhere',
      entityType: 'user',
      entityId: id,
      meta: { count },
    });
    return { signedOut: count };
  });

  // Setting up the second step: a new secret, confirmed with a first code before it counts.
  app.post('/auth/mfa/setup', { preHandler: [requireJwt] }, async (req) => {
    const { rows } = await pool.query<{
      email: string | null;
      employee_id: string | null;
      display_name: string;
      totp_enabled_at: Date | null;
    }>(`SELECT email, employee_id, display_name, totp_enabled_at FROM users WHERE id = $1`, [
      req.authUser!.id,
    ]);
    const user = rows[0];
    if (!user) throw new AppError('unauthorized', 'This account is no longer active');
    if (user.totp_enabled_at) {
      throw new AppError('conflict', 'Two-step sign-in is already on');
    }
    const secret = newTotpSecret();
    await pool.query(`UPDATE users SET totp_pending_secret = $2 WHERE id = $1`, [
      req.authUser!.id,
      sealSecret(secret),
    ]);
    const url = otpauthUrl(
      secret,
      user.email ?? user.employee_id ?? user.display_name,
      MFA_ISSUER,
    );
    return {
      secret,
      otpauthUrl: url,
      qrCode: await QRCode.toDataURL(url, { width: 240, margin: 1 }),
    };
  });

  app.post('/auth/mfa/enable', { preHandler: [requireJwt] }, async (req) => {
    const body = z.object({ code: z.string().min(1) }).safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'code required');
    const { id, bankId } = req.authUser!;
    const { rows } = await pool.query<{ totp_pending_secret: string | null }>(
      `SELECT totp_pending_secret FROM users WHERE id = $1`,
      [id],
    );
    const pending = rows[0]?.totp_pending_secret;
    if (!pending) throw new AppError('validation_error', 'Start the setup again');
    const step = matchTotp(openSecret(pending), body.data.code, null);
    if (step == null) {
      throw new AppError('validation_error', 'That code is not correct. Try the newest one.');
    }
    const codes = newRecoveryCodes();
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE users SET totp_secret = totp_pending_secret, totp_pending_secret = NULL,
                totp_enabled_at = now(), totp_last_step = $2, recovery_codes = $3
         WHERE id = $1`,
        [id, step, codes.map((code) => sha256Hex(normaliseRecoveryCode(code)))],
      );
      await writeAudit(tx, {
        actorUserId: id,
        bankId,
        action: 'auth.mfa_enabled',
        entityType: 'user',
        entityId: id,
      });
    });
    return { recoveryCodes: codes };
  });

  /** Asks for the password, so that a session left open cannot turn the second step off. */
  async function assertPassword(userId: string, password: string) {
    const { rows } = await pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = $1 AND status = 'active'`,
      [userId],
    );
    if (!rows[0] || !(await verifySecret(rows[0].password_hash, password))) {
      // Not a 401: the session is fine, and clients sign out on 401.
      throw new AppError('validation_error', 'Your password is not correct');
    }
  }

  app.post('/auth/mfa/disable', { preHandler: [requireJwt] }, async (req, reply) => {
    const body = passwordBody.safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'password required');
    const { id, bankId } = req.authUser!;
    await assertPassword(id, body.data.password);
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL,
                totp_last_step = NULL, recovery_codes = '{}'
         WHERE id = $1`,
        [id],
      );
      await writeAudit(tx, {
        actorUserId: id,
        bankId,
        action: 'auth.mfa_disabled',
        entityType: 'user',
        entityId: id,
      });
    });
    reply.code(204);
    return null;
  });

  app.post('/auth/mfa/recovery-codes', { preHandler: [requireJwt] }, async (req) => {
    const body = passwordBody.safeParse(req.body);
    if (!body.success) throw new AppError('validation_error', 'password required');
    const { id } = req.authUser!;
    await assertPassword(id, body.data.password);
    const codes = newRecoveryCodes();
    const { rowCount } = await pool.query(
      `UPDATE users SET recovery_codes = $2 WHERE id = $1 AND totp_enabled_at IS NOT NULL`,
      [id, codes.map((code) => sha256Hex(normaliseRecoveryCode(code)))],
    );
    if (!rowCount) throw new AppError('validation_error', 'Two-step sign-in is off');
    return { recoveryCodes: codes };
  });

  app.post('/auth/reporter/check-in', async (req) => {
    const body = z
      .object({
        siteCode: z.string().optional(),
        qrPayload: z.string().optional(),
        employeeId: z.string().min(1),
        pin: z.string().min(1),
        gps: z
          .object({
            lat: z.number(),
            lng: z.number(),
            accuracyMeters: z.number().optional(),
          })
          .optional(),
      })
      .safeParse(req.body);
    if (!body.success || (!body.data.siteCode && !body.data.qrPayload)) {
      throw new AppError(
        'validation_error',
        'siteCode or qrPayload, employeeId, and pin are required',
      );
    }

    const siteRaw = (body.data.siteCode || body.data.qrPayload || '')
      .trim()
      .toUpperCase();

    const atmRes = await pool.query<{
      id: string;
      name: string;
      site_code: string;
      bank_id: string;
      lat: number;
      lng: number;
      bank_name: string;
      bank_status: string;
    }>(
      `SELECT a.id, a.name, a.site_code, a.bank_id, a.lat, a.lng,
              b.name AS bank_name, b.status AS bank_status
       FROM atms a
       JOIN banks b ON b.id = a.bank_id
       WHERE upper(a.site_code) = $1 AND a.retired_at IS NULL`,
      [siteRaw],
    );
    const atm = atmRes.rows[0];
    if (!atm) throw new AppError('unauthorized', 'Invalid site or credentials');

    const userRes = await pool.query<{
      id: string;
      pin_hash: string | null;
      status: string;
      role: string;
    }>(
      `SELECT id, pin_hash, status, role
       FROM users
       WHERE bank_id = $1
         AND employee_id = $2
         AND role = 'queue_reporter'`,
      [atm.bank_id, body.data.employeeId],
    );
    const user = userRes.rows[0];
    if (!user || user.status !== 'active' || !user.pin_hash) {
      await writeAudit(pool, {
        bankId: atm.bank_id,
        action: 'auth.failure',
        entityType: 'reporter',
        meta: { reason: 'user' },
      });
      throw new AppError('unauthorized', 'Invalid site or credentials');
    }
    const pinOk = await verifySecret(user.pin_hash, body.data.pin);
    if (!pinOk) {
      await writeAudit(pool, {
        actorUserId: user.id,
        bankId: atm.bank_id,
        action: 'auth.failure',
        entityType: 'reporter',
        entityId: user.id,
      });
      throw new AppError('unauthorized', 'Invalid site or credentials');
    }

    assertBankActive(atm.bank_status);

    let gpsWarning = false;
    if (body.data.gps) {
      const dist = haversineMeters(
        body.data.gps.lat,
        body.data.gps.lng,
        atm.lat,
        atm.lng,
      );
      if (dist > config.gpsSoftRadiusM) gpsWarning = true;
      if (
        body.data.gps.accuracyMeters != null &&
        body.data.gps.accuracyMeters > 100
      ) {
        gpsWarning = true;
      }
    }

    const sessionToken = randomToken(32);
    const tokenHash = sha256Hex(sessionToken);
    const expiresAt = new Date(
      Date.now() + config.reporterSessionHours * 3600 * 1000,
    );
    const sessionId = randomUUID();

    // Expire prior sessions (do not DELETE — observations may still reference them).
    await pool.query(
      `UPDATE reporter_sessions SET expires_at = now()
       WHERE user_id = $1 AND expires_at > now()`,
      [user.id],
    );
    // Clear leftover running timers so a new check-in starts with a clean concurrent budget.
    await pool.query(
      `UPDATE service_timer_events
       SET status = 'cancelled', ended_at = now()
       WHERE user_id = $1 AND status = 'running' AND ended_at IS NULL`,
      [user.id],
    );
    await pool.query(
      `INSERT INTO reporter_sessions (id, user_id, atm_id, token_hash, expires_at, gps_warn)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [sessionId, user.id, atm.id, tokenHash, expiresAt.toISOString(), gpsWarning],
    );

    await writeAudit(pool, {
      actorUserId: user.id,
      bankId: atm.bank_id,
      action: 'reporter.check_in',
      entityType: 'atm',
      entityId: atm.id,
      meta: { gpsWarning },
    });

    return {
      sessionToken,
      expiresAt: expiresAt.toISOString(),
      gpsWarning,
      atm: {
        id: atm.id,
        name: atm.name,
        siteCode: atm.site_code,
        bankName: atm.bank_name,
      },
    };
  });
}
