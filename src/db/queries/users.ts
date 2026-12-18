/**
 * @module db/queries/users
 * @layer query
 * @description Typed SQL accessors for bank/platform users.
 */

import { randomUUID } from 'node:crypto';
import type { DbClient } from '../pool.js';

export type UserRow = {
  id: string;
  email: string | null;
  employee_id: string | null;
  display_name: string;
  role: string;
  status: string;
};

export function toUserDto(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    employeeId: u.employee_id,
    displayName: u.display_name,
    role: u.role,
    status: u.status,
  };
}

export type UserListRow = UserRow & {
  must_change_password: boolean;
  created_at: Date;
  last_sign_in_at: Date | null;
  mfa_enabled: boolean;
  locked: boolean;
};

/** The list adds when each person last signed in or checked in at an ATM, from the audit log. */
export function toUserListDto(u: UserListRow) {
  return {
    ...toUserDto(u),
    mustChangePassword: u.must_change_password,
    createdAt: u.created_at.toISOString(),
    lastSignInAt: u.last_sign_in_at?.toISOString() ?? null,
    mfaEnabled: u.mfa_enabled,
    /** Locked for a while after too many wrong passwords or codes. */
    locked: u.locked,
  };
}

export async function listBankUsers(db: DbClient, bankId: string) {
  const { rows } = await db.query<UserListRow>(
    `SELECT u.id, u.email, u.employee_id, u.display_name, u.role, u.status,
            u.must_change_password, u.created_at, s.last_sign_in_at,
            u.totp_enabled_at IS NOT NULL AS mfa_enabled,
            COALESCE(u.locked_until > now(), false) AS locked
     FROM users u
     LEFT JOIN (
       SELECT actor_user_id, max(at) AS last_sign_in_at
       FROM audit_events
       WHERE bank_id = $1 AND action IN ('auth.login', 'reporter.check_in')
       GROUP BY actor_user_id
     ) s ON s.actor_user_id = u.id
     WHERE u.bank_id = $1
     ORDER BY u.display_name`,
    [bankId],
  );
  return rows;
}

export async function getBankUser(db: DbClient, userId: string, bankId: string) {
  const { rows } = await db.query<UserRow>(
    `SELECT id, email, employee_id, display_name, role, status
     FROM users WHERE id = $1 AND bank_id = $2`,
    [userId, bankId],
  );
  return rows[0] ?? null;
}

/** The new user has to replace `passwordHash` before doing anything else. */
export async function createBankUser(
  db: DbClient,
  input: {
    bankId: string;
    role: string;
    email?: string;
    employeeId?: string;
    displayName?: string;
    passwordHash: string;
    pinHash: string | null;
  },
) {
  const id = randomUUID();
  const displayName =
    input.displayName ?? input.employeeId ?? input.email ?? 'User';
  await db.query(
    `INSERT INTO users (id, bank_id, role, email, employee_id, display_name, password_hash, pin_hash, status, must_change_password)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',true)`,
    [
      id,
      input.bankId,
      input.role,
      input.email ?? null,
      input.employeeId ?? null,
      displayName,
      input.passwordHash,
      input.pinHash,
    ],
  );
  return {
    id,
    email: input.email ?? null,
    employeeId: input.employeeId ?? null,
    displayName,
    role: input.role,
    status: 'active',
  };
}

export async function updateBankUser(
  db: DbClient,
  userId: string,
  bankId: string,
  patch: {
    displayName?: string;
    role?: string;
    status?: string;
    passwordHash?: string;
    mustChangePassword?: boolean;
    pinHash?: string;
  },
) {
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, val: unknown) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.displayName != null) push('display_name', patch.displayName);
  if (patch.role != null) push('role', patch.role);
  if (patch.status != null) push('status', patch.status);
  if (patch.passwordHash) push('password_hash', patch.passwordHash);
  if (patch.mustChangePassword != null) {
    push('must_change_password', patch.mustChangePassword);
  }
  if (patch.pinHash) push('pin_hash', patch.pinHash);
  if (!sets.length) return getBankUser(db, userId, bankId);

  params.push(userId, bankId);
  await db.query(
    `UPDATE users SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND bank_id = $${params.length}`,
    params,
  );
  return getBankUser(db, userId, bankId);
}

export async function deactivateBankUser(
  db: DbClient,
  userId: string,
  bankId: string,
) {
  const res = await db.query(
    `UPDATE users SET status = 'disabled' WHERE id = $1 AND bank_id = $2`,
    [userId, bankId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function getActivePasswordHash(
  db: DbClient,
  userId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ password_hash: string }>(
    `SELECT password_hash FROM users WHERE id = $1 AND status = 'active'`,
    [userId],
  );
  return rows[0]?.password_hash ?? null;
}

/** For a password the user chose themselves. */
export async function setOwnPasswordHash(
  db: DbClient,
  userId: string,
  passwordHash: string,
) {
  await db.query(
    `UPDATE users SET password_hash = $1, must_change_password = false WHERE id = $2`,
    [passwordHash, userId],
  );
}
