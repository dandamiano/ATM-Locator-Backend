/**
 * @module services/users
 * @layer service
 * @description Bank user CRUD (PIN required for queue_reporter).
 */

import { diffFields } from '../audit/diff.js';
import { writeAudit } from '../audit/log.js';
import { hashSecret, verifySecret } from '../auth/crypto.js';
import type { AuthUser } from '../auth/jwt.js';
import { revokeSessions } from '../auth/sessions.js';
import { AppError } from '../http/errors.js';
import { pool, withTransaction, type DbClient } from '../db/pool.js';
import * as usersQ from '../db/queries/users.js';

export const MIN_PASSWORD_LENGTH = 8;

export async function listUsers(bankId: string) {
  const rows = await usersQ.listBankUsers(pool, bankId);
  return { users: rows.map(usersQ.toUserListDto) };
}

export async function getUser(bankId: string, userId: string) {
  const u = await usersQ.getBankUser(pool, userId, bankId);
  if (!u) throw new AppError('not_found', 'User not found');
  return usersQ.toUserDto(u);
}

type NewUser = {
  email?: string;
  employeeId?: string;
  displayName?: string;
  role: 'bank_admin' | 'bank_operator' | 'queue_reporter';
  password: string;
  pin?: string;
};

export async function createUser(bankId: string, actorUserId: string, body: NewUser) {
  return withTransaction((tx) => insertUser(tx, bankId, actorUserId, body));
}

/** Creates a user as part of a larger transaction. */
export async function insertUser(
  tx: DbClient,
  bankId: string,
  actorUserId: string,
  body: NewUser,
) {
  if (body.role === 'queue_reporter' && !body.pin) {
    throw new AppError('validation_error', 'PIN required for queue_reporter');
  }
  const passwordHash = await hashSecret(body.password);
  const pinHash = body.pin ? await hashSecret(body.pin) : null;
  const created = await usersQ.createBankUser(tx, {
    bankId,
    role: body.role,
    email: body.email,
    employeeId: body.employeeId,
    displayName: body.displayName,
    passwordHash,
    pinHash,
  });
  await writeAudit(tx, {
    actorUserId,
    bankId,
    action: 'user.created',
    entityType: 'user',
    entityId: created.id,
    meta: { role: created.role },
  });
  return created;
}

export async function patchUser(
  bankId: string,
  actorUserId: string,
  userId: string,
  body: {
    displayName?: string;
    role?: 'bank_admin' | 'bank_operator' | 'queue_reporter';
    status?: 'active' | 'disabled';
    password?: string;
    pin?: string;
  },
  /** Kept open when administrators set their own password. */
  actorSessionId?: string,
) {
  const existing = await usersQ.getBankUser(pool, userId, bankId);
  if (!existing) throw new AppError('not_found', 'User not found');
  const passwordHash = body.password ? await hashSecret(body.password) : undefined;
  const pinHash = body.pin ? await hashSecret(body.pin) : undefined;

  return withTransaction(async (tx) => {
    const row = await usersQ.updateBankUser(tx, userId, bankId, {
      displayName: body.displayName,
      role: body.role,
      status: body.status,
      passwordHash,
      // A password set by somebody else is only good for the next sign-in.
      mustChangePassword: passwordHash ? userId !== actorUserId : undefined,
      pinHash,
    });
    // A new password from an admin is for someone who lost access: it also turns off the second
    // step (their phone may be gone too) and the lockout. Old sessions end with the old password.
    if (passwordHash && userId !== actorUserId) {
      await tx.query(
        `UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled_at = NULL,
                totp_last_step = NULL, recovery_codes = '{}', failed_logins = 0, locked_until = NULL
         WHERE id = $1`,
        [userId],
      );
    }
    if (passwordHash || body.status === 'disabled') {
      await revokeSessions(tx, userId, userId === actorUserId ? actorSessionId : undefined);
    }
    const updated = usersQ.toUserDto(row!);
    const changes = diffFields(usersQ.toUserDto(existing), updated, [
      'displayName',
      'role',
      'status',
    ]);
    // That a secret changed is recorded, never its value.
    const meta = {
      ...(Object.keys(changes).length > 0 && { changes }),
      ...(passwordHash && { passwordReset: true }),
      ...(pinHash && { pinReset: true }),
    };
    if (Object.keys(meta).length > 0) {
      await writeAudit(tx, {
        actorUserId,
        bankId,
        action: 'user.updated',
        entityType: 'user',
        entityId: userId,
        meta,
      });
    }
    return updated;
  });
}

export async function deactivateUser(
  bankId: string,
  actorUserId: string,
  userId: string,
) {
  await withTransaction(async (tx) => {
    const ok = await usersQ.deactivateBankUser(tx, userId, bankId);
    if (!ok) throw new AppError('not_found', 'User not found');
    await revokeSessions(tx, userId);
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'user.deactivated',
      entityType: 'user',
      entityId: userId,
    });
  });
}

/** For any signed-in user, including platform staff. */
export async function changeOwnPassword(
  user: AuthUser,
  input: { currentPassword: string; newPassword: string },
) {
  const currentHash = await usersQ.getActivePasswordHash(pool, user.id);
  if (!currentHash) throw new AppError('unauthorized', 'This account is no longer active');
  if (!(await verifySecret(currentHash, input.currentPassword))) {
    // Not a 401: the session is fine, and clients sign out on 401.
    throw new AppError('validation_error', 'Your current password is not correct');
  }
  if (input.newPassword === input.currentPassword) {
    throw new AppError('validation_error', 'Choose a password that differs from the current one');
  }
  const passwordHash = await hashSecret(input.newPassword);
  await withTransaction(async (tx) => {
    await usersQ.setOwnPasswordHash(tx, user.id, passwordHash);
    await writeAudit(tx, {
      actorUserId: user.id,
      bankId: user.bankId,
      action: 'auth.password_changed',
      entityType: 'user',
      entityId: user.id,
    });
  });
}
