/**
 * @module http/db-errors
 * @layer http
 * @description Turns PostgreSQL unique violations into readable 409s instead of 500s.
 */

import { AppError } from './errors.js';

const UNIQUE_VIOLATION = '23505';

const MESSAGES: Record<string, string> = {
  users_email_key: 'This email is already in use',
  users_bank_id_employee_id_key: 'This employee ID is already in use',
  atms_site_code_key: 'This site code is already in use',
  banks_slug_key: 'This short name is already in use',
};

export function conflictFromDbError(err: unknown): AppError | null {
  const { code, constraint } = (err ?? {}) as { code?: string; constraint?: string };
  if (code !== UNIQUE_VIOLATION) return null;
  return new AppError('conflict', MESSAGES[constraint ?? ''] ?? 'This value is already in use');
}
