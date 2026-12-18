/**
 * @module banks/routes
 * @layer http
 * @description Bank portal HTTP adapters — validate, authorize, call services.
 */

import type { FastifyInstance } from 'fastify';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { z } from 'zod';
import { AppError } from '../http/errors.js';
import {
  requireBankTenant,
  requireJwt,
  requireRoles,
} from '../auth/guards.js';
import { config } from '../config.js';
import { requireBankId } from '../tenancy/assert.js';
import * as bankService from '../services/banks.js';
import * as atmService from '../services/atms.js';
import * as userService from '../services/users.js';
import * as maintenance from '../maintenance/service.js';
import { AuditQuery, listAudit } from '../audit/list.js';
import { atmHistory, HISTORY_DAYS } from '../atms/history.js';
import { listAlerts, markAlertsSeen } from '../alerts/inbox.js';

const LOGO_EXTENSIONS = ['png', 'svg'];

const STATUSES = [
  'operational',
  'out_of_cash',
  'out_of_service',
  'maintenance',
  'temporarily_unavailable',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ATM in the path; a malformed ID is a missing ATM, not a server error. */
function atmIdOf(params: unknown) {
  const { atmId } = params as { atmId: string };
  if (!UUID.test(atmId)) throw new AppError('not_found', 'ATM not found');
  return atmId;
}

const text = (max: number, what: string) =>
  z.string().trim().min(1, `${what} is missing`).max(max, `${what} is too long`);

/** One ATM of an import. Messages are shown to the person next to the row. */
const ImportAtm = z.object({
  siteCode: text(40, 'Site code').regex(
    /^[A-Za-z0-9_-]+$/,
    'Use only letters, digits, - and _ in the site code',
  ),
  name: text(120, 'Name'),
  region: z.string().trim().max(80).default(''),
  district: z.string().trim().max(80).default(''),
  town: text(80, 'Town'),
  directionsHint: z.string().trim().max(160, 'How to find it is too long').optional(),
  lat: z.number({ error: 'Latitude must be a number' }).min(-90, 'Latitude must be -90 to 90').max(90, 'Latitude must be -90 to 90'),
  lng: z.number({ error: 'Longitude must be a number' }).min(-180, 'Longitude must be -180 to 180').max(180, 'Longitude must be -180 to 180'),
  hours: z.string().trim().max(120).optional(),
  status: z
    .enum(STATUSES, { error: 'Unknown status' })
    .default('operational'),
  activeLanes: z
    .number({ error: 'Lanes must be a whole number' })
    .int('Lanes must be a whole number')
    .min(1, 'At least 1 lane')
    .max(20, 'At most 20 lanes')
    .default(1),
});

export async function bankRoutes(app: FastifyInstance) {
  const bankAuth = [requireJwt, requireBankTenant];

  app.get(
    '/bank/profile',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => bankService.getProfile(requireBankId(req.authUser!)),
  );

  app.patch(
    '/bank/profile',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) => {
      const body = z
        .object({
          name: z.string().min(1).optional(),
          brandColor: z
            .string()
            .regex(/^#[0-9a-f]{6}$/i)
            .nullable()
            .optional(),
          alerts: z
            .object({
              emails: z.array(z.string().trim().email()).max(bankService.MAX_ALERT_EMAILS),
              afterMinutes: z
                .number()
                .int()
                .refine((value) =>
                  (bankService.ALERT_AFTER_MINUTES as readonly number[]).includes(value),
                ),
              weeklySummary: z.boolean().optional(),
              monthlyReport: z.boolean().optional(),
            })
            .optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Invalid body', { issues: body.error.issues });
      }
      return bankService.patchProfile(
        requireBankId(req.authUser!),
        req.authUser!.id,
        body.data,
      );
    },
  );

  app.post(
    '/bank/logo',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) => {
      const file = await req.file();
      if (!file) throw new AppError('validation_error', 'file required');
      const bankId = requireBankId(req.authUser!);
      // Served publicly from /files, so only image types are stored.
      const ext = file.filename.split('.').pop()?.toLowerCase() ?? '';
      if (!LOGO_EXTENSIONS.includes(ext)) {
        throw new AppError('validation_error', 'The logo must be a PNG or SVG file');
      }
      const key = `logos/${bankId}.${ext}`;
      await mkdir(join(config.objectStoreDir, 'logos'), { recursive: true });
      await pipeline(file.file, createWriteStream(join(config.objectStoreDir, key)));
      return bankService.setLogoObjectKey(bankId, req.authUser!.id, key);
    },
  );

  app.get(
    '/bank/users',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => userService.listUsers(requireBankId(req.authUser!)),
  );

  app.post(
    '/bank/users',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const body = z
        .object({
          email: z.string().email().optional(),
          employeeId: z.string().optional(),
          displayName: z.string().optional(),
          role: z.enum(['bank_admin', 'bank_operator', 'queue_reporter']),
          password: z.string().min(8),
          pin: z.string().optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Invalid user payload', {
          issues: body.error.issues,
        });
      }
      const created = await userService.createUser(
        requireBankId(req.authUser!),
        req.authUser!.id,
        body.data,
      );
      reply.code(201);
      return created;
    },
  );

  app.get(
    '/bank/users/:userId',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const { userId } = req.params as { userId: string };
      return userService.getUser(requireBankId(req.authUser!), userId);
    },
  );

  app.patch(
    '/bank/users/:userId',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) => {
      const { userId } = req.params as { userId: string };
      const body = z
        .object({
          displayName: z.string().optional(),
          role: z.enum(['bank_admin', 'bank_operator', 'queue_reporter']).optional(),
          status: z.enum(['active', 'disabled']).optional(),
          password: z.string().min(8).optional(),
          pin: z.string().optional(),
        })
        .safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', 'Invalid patch');
      return userService.patchUser(
        requireBankId(req.authUser!),
        req.authUser!.id,
        userId,
        body.data,
        req.authUser!.sessionId,
      );
    },
  );

  app.delete(
    '/bank/users/:userId',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const { userId } = req.params as { userId: string };
      await userService.deactivateUser(
        requireBankId(req.authUser!),
        req.authUser!.id,
        userId,
      );
      reply.code(204);
      return null;
    },
  );

  app.get(
    '/bank/atms',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const q = z
        .object({
          status: z.string().optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(50),
        })
        .parse(req.query);
      return atmService.listBankAtms({
        bankId: requireBankId(req.authUser!),
        ...q,
      });
    },
  );

  app.post(
    '/bank/atms',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const body = z
        .object({
          siteCode: z.string().min(1),
          name: z.string().min(1),
          region: z.string().default(''),
          district: z.string().default(''),
          town: z.string().default(''),
          directionsHint: z.string().trim().max(160, 'How to find it is too long').optional(),
          lat: z.number(),
          lng: z.number(),
          hours: z.string().optional(),
          status: z.string().default('operational'),
          activeLanes: z.number().int().min(1).default(1),
          services: z.record(z.string(), z.boolean()).optional(),
          cardBrands: z.record(z.string(), z.boolean()).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Invalid ATM payload', {
          issues: body.error.issues,
        });
      }
      const created = await atmService.createAtm(
        requireBankId(req.authUser!),
        req.authUser!.id,
        body.data,
      );
      reply.code(201);
      return created;
    },
  );

  // Many ATMs at once, e.g. from a spreadsheet. All rows are checked before any is added.
  app.post(
    '/bank/atms/import',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) => {
      const shape = z.object({
        dryRun: z.boolean().default(false),
        atms: z.array(z.unknown()).min(1).max(atmService.MAX_IMPORT_ROWS),
      });
      const body = shape.safeParse(req.body);
      if (!body.success) {
        throw new AppError(
          'validation_error',
          `Send between 1 and ${atmService.MAX_IMPORT_ROWS} ATMs at a time`,
        );
      }
      const atms: atmService.ImportAtm[] = [];
      const issues: atmService.ImportIssue[] = [];
      body.data.atms.forEach((raw, index) => {
        const row = ImportAtm.safeParse(raw);
        if (row.success) atms.push(row.data);
        else {
          for (const issue of row.error.issues) {
            issues.push({ index, field: String(issue.path[0] ?? ''), message: issue.message });
          }
        }
      });
      if (issues.length > 0) {
        throw new AppError('validation_error', 'Some rows have problems. Nothing was imported.', {
          issues,
        });
      }
      return atmService.importAtms(
        requireBankId(req.authUser!),
        req.authUser!.id,
        atms,
        body.data.dryRun,
      );
    },
  );

  // One status for many ATMs, e.g. all ATMs of a town during a power cut.
  app.post(
    '/bank/atms/status',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const body = z
        .object({
          atmIds: z.array(z.string().uuid()).min(1).max(atmService.MAX_BULK_ATMS),
          status: z.enum(STATUSES),
          note: z.string().max(200).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Choose up to 200 ATMs and a known status', {
          issues: body.error.issues,
        });
      }
      return atmService.setStatuses(
        requireBankId(req.authUser!),
        req.authUser!.id,
        body.data.atmIds,
        body.data.status,
        body.data.note,
      );
    },
  );

  app.get(
    '/bank/maintenance',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => ({ items: await maintenance.listUpcoming(requireBankId(req.authUser!), 30) }),
  );

  // One window for many ATMs, e.g. a planned power cut in a town.
  app.post(
    '/bank/maintenance',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req, reply) => {
      const body = z
        .object({
          atmIds: z.array(z.string().uuid()).min(1).max(maintenance.MAX_PLAN_ATMS),
          startsAt: z.string().datetime({ offset: true }),
          endsAt: z.string().datetime({ offset: true }),
          note: z.string().trim().max(200).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Choose up to 200 ATMs, a start and an end', {
          issues: body.error.issues,
        });
      }
      const { atmIds, ...window } = body.data;
      const result = await maintenance.planWindows(
        requireBankId(req.authUser!),
        req.authUser!.id,
        atmIds,
        window,
      );
      reply.code(201);
      return result;
    },
  );

  app.get(
    '/bank/atms/:atmId/history',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const atmId = atmIdOf(req.params);
      const days = Number((req.query as { days?: string }).days ?? 30);
      if (!(HISTORY_DAYS as readonly number[]).includes(days)) {
        throw new AppError('validation_error', `Days must be one of ${HISTORY_DAYS.join(', ')}`);
      }
      return atmHistory(requireBankId(req.authUser!), atmId, days);
    },
  );

  // Alerts in the back office: the same events as the alert emails.
  app.get(
    '/bank/alerts',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => listAlerts(requireBankId(req.authUser!), req.authUser!.id),
  );

  app.post(
    '/bank/alerts/seen',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req, reply) => {
      await markAlertsSeen(req.authUser!.id);
      reply.code(204);
      return null;
    },
  );

  app.get(
    '/bank/atms/:atmId/maintenance',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const atmId = atmIdOf(req.params);
      return { items: await maintenance.listForAtm(requireBankId(req.authUser!), atmId) };
    },
  );

  app.post(
    '/bank/atms/:atmId/maintenance',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req, reply) => {
      const atmId = atmIdOf(req.params);
      const body = z
        .object({
          startsAt: z.string().datetime({ offset: true }),
          endsAt: z.string().datetime({ offset: true }),
          note: z.string().trim().max(200).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        throw new AppError('validation_error', 'Give a start and an end', {
          issues: body.error.issues,
        });
      }
      const window = await maintenance.planWindow(
        requireBankId(req.authUser!),
        req.authUser!.id,
        atmId,
        body.data,
      );
      reply.code(201);
      return window;
    },
  );

  app.delete(
    '/bank/atms/:atmId/maintenance/:id',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req, reply) => {
      const atmId = atmIdOf(req.params);
      const { id } = req.params as { id: string };
      if (!/^\d{1,18}$/.test(id)) throw new AppError('not_found', 'Maintenance not found');
      await maintenance.stopWindow(requireBankId(req.authUser!), req.authUser!.id, atmId, id);
      reply.code(204);
      return null;
    },
  );

  // The bank's own audit log: who changed what at this bank.
  app.get(
    '/bank/audit',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) =>
      listAudit({ ...AuditQuery.parse(req.query), bankId: requireBankId(req.authUser!) }),
  );

  app.get(
    '/bank/atms/:atmId',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const { atmId } = req.params as { atmId: string };
      return atmService.getOwnedAtm(requireBankId(req.authUser!), atmId);
    },
  );

  app.patch(
    '/bank/atms/:atmId',
    { preHandler: [...bankAuth, requireRoles('bank_admin', 'bank_operator')] },
    async (req) => {
      const { atmId } = req.params as { atmId: string };
      const body = z
        .object({
          name: z.string().optional(),
          region: z.string().optional(),
          district: z.string().optional(),
          town: z.string().optional(),
          directionsHint: z.string().trim().max(160, 'How to find it is too long').optional(),
          lat: z.number().optional(),
          lng: z.number().optional(),
          hours: z.string().optional(),
          status: z.string().optional(),
          statusNote: z.string().max(200).optional(),
          activeLanes: z.number().int().min(1).optional(),
          services: z.record(z.string(), z.boolean()).optional(),
          cardBrands: z.record(z.string(), z.boolean()).optional(),
        })
        .safeParse(req.body);
      if (!body.success) throw new AppError('validation_error', 'Invalid patch');
      return atmService.patchAtm({
        bankId: requireBankId(req.authUser!),
        atmId,
        actorUserId: req.authUser!.id,
        role: req.authUser!.role,
        body: body.data,
      });
    },
  );

  app.delete(
    '/bank/atms/:atmId',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const { atmId } = req.params as { atmId: string };
      await atmService.retireAtm(
        requireBankId(req.authUser!),
        req.authUser!.id,
        atmId,
      );
      reply.code(204);
      return null;
    },
  );

  app.get(
    '/bank/atms/:atmId/qr.pdf',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const { atmId } = req.params as { atmId: string };
      const atm = await atmService.getAtmQrMeta(
        requireBankId(req.authUser!),
        atmId,
      );
      // Check-in reads the QR payload as the site code.
      const qrCode = await QRCode.toBuffer(atm.site_code, { width: 600, margin: 1 });
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];
      doc.on('data', (c) => chunks.push(c as Buffer));
      const done = new Promise<Buffer>((resolve) => {
        doc.on('end', () => resolve(Buffer.concat(chunks)));
      });
      doc.fontSize(14).text(atm.bank_name, { align: 'center' });
      doc.moveDown(0.5);
      doc.fontSize(24).text(atm.name, { align: 'center' });
      doc.moveDown();
      const qrSize = 280;
      doc.image(qrCode, (doc.page.width - qrSize) / 2, doc.y, { width: qrSize });
      doc.y += qrSize + 20;
      doc.fontSize(20).text(atm.site_code, { align: 'center' });
      doc.moveDown(0.5);
      doc
        .fontSize(12)
        .text('Scan this code, or enter the site code, in the queue reporter app.', {
          align: 'center',
        });
      doc.end();
      const pdf = await done;
      reply
        .header('Content-Type', 'application/pdf')
        .header(
          'Content-Disposition',
          `attachment; filename="${atm.site_code}.pdf"`,
        )
        .send(pdf);
    },
  );

  app.get(
    '/bank/api-keys',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req) => bankService.listApiKeys(requireBankId(req.authUser!)),
  );

  app.post(
    '/bank/api-keys',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const body = z
        .object({
          label: z.string().optional(),
          scopes: z.array(z.string()).default(['atms:write']),
        })
        .safeParse(req.body ?? {});
      if (!body.success) throw new AppError('validation_error', 'Invalid body');
      const created = await bankService.createApiKey(
        requireBankId(req.authUser!),
        req.authUser!.id,
        body.data,
      );
      reply.code(201);
      return created;
    },
  );

  app.delete(
    '/bank/api-keys/:keyId',
    { preHandler: [...bankAuth, requireRoles('bank_admin')] },
    async (req, reply) => {
      const { keyId } = req.params as { keyId: string };
      await bankService.revokeApiKey(
        requireBankId(req.authUser!),
        req.authUser!.id,
        keyId,
      );
      reply.code(204);
      return null;
    },
  );
}
