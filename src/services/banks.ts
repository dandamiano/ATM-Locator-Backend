/**
 * @module services/banks
 * @layer service
 * @description Bank profile, logo, and API key lifecycle.
 */

import { randomUUID } from 'node:crypto';
import { apiKeyParts } from '../auth/crypto.js';
import { AppError } from '../http/errors.js';
import { diffFields } from '../audit/diff.js';
import { writeAudit } from '../audit/log.js';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { insertUser } from './users.js';

export function logoUrl(key: string | null): string | null {
  if (!key) return null;
  if (key.startsWith('http')) return key;
  return `${config.publicBaseUrl}/files/${key.replace(/^\/+/, '')}`;
}

export async function getProfile(bankId: string) {
  const { rows } = await pool.query<{
    id: string;
    name: string;
    slug: string;
    status: string;
    logo_object_key: string | null;
    brand_color: string | null;
    alert_emails: string[];
    alert_after_minutes: number;
    weekly_summary: boolean;
    monthly_report: boolean;
  }>(
    `SELECT id, name, slug, status, logo_object_key, brand_color, alert_emails, alert_after_minutes,
            weekly_summary, monthly_report
     FROM banks WHERE id = $1`,
    [bankId],
  );
  const b = rows[0];
  if (!b) throw new AppError('not_found', 'Bank not found');
  return {
    id: b.id,
    name: b.name,
    slug: b.slug,
    status: b.status,
    logoUrl: logoUrl(b.logo_object_key),
    brandColor: b.brand_color,
    alerts: {
      emails: b.alert_emails,
      afterMinutes: b.alert_after_minutes,
      /** A summary of the past week every Monday morning, to the same addresses. */
      weeklySummary: b.weekly_summary,
      /** Last month's PDF report on the 1st of each month, to the same addresses. */
      monthlyReport: b.monthly_report,
      /** False while the server has no mail server (SMTP_URL): then no alert goes out. */
      mailReady: Boolean(config.smtpUrl),
    },
  };
}

/** How long an ATM may be out of action before the bank gets an email, in minutes. */
export const ALERT_AFTER_MINUTES = [30, 60, 120, 240, 480] as const;
export const MAX_ALERT_EMAILS = 10;

export type ProfilePatch = {
  name?: string;
  brandColor?: string | null;
  alerts?: {
    emails: string[];
    afterMinutes: number;
    weeklySummary?: boolean;
    monthlyReport?: boolean;
  };
};

/** `brandColor: null` goes back to the standard colour. */
export async function patchProfile(
  bankId: string,
  actorUserId: string,
  patch: ProfilePatch,
) {
  const before = await getProfile(bankId);
  const emails = patch.alerts
    ? [...new Set(patch.alerts.emails.map((email) => email.trim().toLowerCase()))]
    : before.alerts.emails;
  const after = {
    name: patch.name ?? before.name,
    brandColor:
      patch.brandColor === undefined
        ? before.brandColor
        : (patch.brandColor?.toLowerCase() ?? null),
    alertEmails: emails,
    alertAfterMinutes: patch.alerts?.afterMinutes ?? before.alerts.afterMinutes,
    weeklySummary: patch.alerts?.weeklySummary ?? before.alerts.weeklySummary,
    monthlyReport: patch.alerts?.monthlyReport ?? before.alerts.monthlyReport,
  };
  const changes = diffFields(
    {
      ...before,
      alertEmails: before.alerts.emails,
      alertAfterMinutes: before.alerts.afterMinutes,
      weeklySummary: before.alerts.weeklySummary,
      monthlyReport: before.alerts.monthlyReport,
    },
    after,
    ['name', 'brandColor', 'alertEmails', 'alertAfterMinutes', 'weeklySummary', 'monthlyReport'],
  );
  if (Object.keys(changes).length > 0) {
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE banks SET name = $1, brand_color = $2, alert_emails = $3, alert_after_minutes = $4,
                          weekly_summary = $5, monthly_report = $6
         WHERE id = $7`,
        [
          after.name,
          after.brandColor,
          after.alertEmails,
          after.alertAfterMinutes,
          after.weeklySummary,
          after.monthlyReport,
          bankId,
        ],
      );
      await writeAudit(tx, {
        actorUserId,
        bankId,
        action: 'bank.updated',
        entityType: 'bank',
        entityId: bankId,
        meta: { changes },
      });
    });
  }
  return getProfile(bankId);
}

export type NewBankAdmin = { email: string; displayName?: string; password: string };

/** Onboards a bank. With `admin`, either both are created or neither. */
export async function createBank(
  actorUserId: string,
  input: { name: string; slug: string; admin?: NewBankAdmin },
) {
  const id = randomUUID();
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ created_at: Date }>(
      `INSERT INTO banks (id, name, slug, status) VALUES ($1,$2,$3,'active')
       RETURNING created_at`,
      [id, input.name, input.slug],
    );
    await writeAudit(tx, {
      actorUserId,
      bankId: id,
      action: 'bank.created',
      entityType: 'bank',
      entityId: id,
    });
    if (input.admin) {
      await insertUser(tx, id, actorUserId, { ...input.admin, role: 'bank_admin' });
    }
    return {
      id,
      name: input.name,
      slug: input.slug,
      status: 'active',
      logoUrl: null,
      brandColor: null,
      adminCount: input.admin ? 1 : 0,
      createdAt: rows[0]!.created_at.toISOString(),
    };
  });
}

/** For platform staff: a bank without an administrator cannot add one itself. */
export async function addBankAdmin(bankId: string, actorUserId: string, admin: NewBankAdmin) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(`SELECT 1 FROM banks WHERE id = $1`, [bankId]);
    if (!rows[0]) throw new AppError('not_found', 'Bank not found');
    return insertUser(tx, bankId, actorUserId, { ...admin, role: 'bank_admin' });
  });
}

export async function setLogoObjectKey(bankId: string, actorUserId: string, key: string) {
  await withTransaction(async (tx) => {
    await tx.query(`UPDATE banks SET logo_object_key = $1 WHERE id = $2`, [key, bankId]);
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'bank.logo_updated',
      entityType: 'bank',
      entityId: bankId,
    });
  });
  return { logoUrl: logoUrl(key) };
}

export async function listApiKeys(bankId: string) {
  const { rows } = await pool.query(
    `SELECT id, key_prefix, label, scopes, created_at, revoked_at, last_used_at
     FROM api_credentials WHERE bank_id = $1 ORDER BY created_at DESC`,
    [bankId],
  );
  return {
    keys: rows.map((k) => ({
      id: k.id,
      keyPrefix: k.key_prefix,
      label: k.label,
      scopes: k.scopes,
      createdAt: k.created_at.toISOString(),
      revokedAt: k.revoked_at ? k.revoked_at.toISOString() : null,
      /** Updated at most once a minute. */
      lastUsedAt: k.last_used_at ? k.last_used_at.toISOString() : null,
    })),
  };
}

export async function createApiKey(
  bankId: string,
  actorUserId: string,
  input: { label?: string; scopes: string[] },
) {
  const { raw, prefix, hash } = apiKeyParts();
  const id = randomUUID();
  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO api_credentials (id, bank_id, key_prefix, key_hash, label, scopes)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, bankId, prefix, hash, input.label ?? null, input.scopes],
    );
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'api_key.created',
      entityType: 'api_credential',
      entityId: id,
    });
  });
  return { id, keyPrefix: prefix, apiKey: raw };
}

export async function revokeApiKey(bankId: string, actorUserId: string, keyId: string) {
  await withTransaction(async (tx) => {
    const res = await tx.query(
      `UPDATE api_credentials SET revoked_at = now()
       WHERE id = $1 AND bank_id = $2 AND revoked_at IS NULL`,
      [keyId, bankId],
    );
    if ((res.rowCount ?? 0) === 0) throw new AppError('not_found', 'API key not found');
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'api_key.revoked',
      entityType: 'api_credential',
      entityId: keyId,
    });
  });
}

/** What the sign-in page of one bank shows. Suspended banks are not shown. */
export async function getPublicBranding(slug: string) {
  const { rows } = await pool.query<{
    name: string;
    slug: string;
    logo_object_key: string | null;
    brand_color: string | null;
  }>(
    `SELECT name, slug, logo_object_key, brand_color FROM banks
     WHERE slug = $1 AND status = 'active'`,
    [slug.toLowerCase()],
  );
  const bank = rows[0];
  if (!bank) throw new AppError('not_found', 'Bank not found');
  return {
    name: bank.name,
    slug: bank.slug,
    logoUrl: logoUrl(bank.logo_object_key),
    brandColor: bank.brand_color,
  };
}
