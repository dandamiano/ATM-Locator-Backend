/**
 * Status notes and an ATM's history, planning maintenance for many ATMs, the alerts in the back
 * office, the monthly report email and planned maintenance in the public API, on a bank of its own.
 * Needs a migrated and seeded database; leaves its test bank behind.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { runAlerts } from '../src/alerts/job.js';
import { runMonthlyReports } from '../src/alerts/monthly.js';
import { pool } from '../src/db/pool.js';
import type { Mail } from '../src/mail/mailer.js';

const PASSWORD = 'ChangeMe123!';
const FIRST_PASSWORD = 'FirstPass1!';
const tag = randomUUID().slice(0, 8);
const bankName = `History Bank ${tag}`;

let app: Awaited<ReturnType<typeof buildApp>>;
let adminToken: string;
let operatorToken: string;
let bankId: string;

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  token?: string,
  body?: unknown,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body !== undefined && { payload: body as object }),
  });
  const isJson = String(res.headers['content-type']).includes('json');
  return { status: res.statusCode, body: isJson ? res.json() : res.rawPayload };
}

const login = (email: string, password = PASSWORD) =>
  call('POST', '/auth/login', undefined, { email, password });

async function firstSignIn(email: string) {
  const token = (await login(email, FIRST_PASSWORD)).body.accessToken;
  await call('POST', '/auth/password', token, {
    currentPassword: FIRST_PASSWORD,
    newPassword: PASSWORD,
  });
  return token as string;
}

let atmCount = 0;
async function newAtm() {
  atmCount += 1;
  const created = await call('POST', '/bank/atms', adminToken, {
    siteCode: `HIS-${tag}-${atmCount}`,
    name: `History ATM ${atmCount}`,
    town: 'Zomba',
    lat: -15.38,
    lng: 35.33,
  });
  expect(created.status).toBe(201);
  return created.body as { id: string };
}

/** Moves the ATM's current status back in time, as if it had been set `hours` ago. */
const backdate = (atmId: string, hours: number) =>
  pool.query(
    `UPDATE atm_status_history
     SET started_at = now() - $2 * interval '1 hour', recorded_at = now() - $2 * interval '1 hour'
     WHERE atm_id = $1 AND ended_at IS NULL`,
    [atmId, hours],
  );

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  const platformToken = (await login('platform@atmlocator.mw')).body.accessToken;
  const adminEmail = `his-admin-${tag}@example.com`;
  const bank = await call('POST', '/platform/banks', platformToken, {
    name: bankName,
    slug: `his-${tag}`,
    admin: { email: adminEmail, displayName: 'History Admin', password: FIRST_PASSWORD },
  });
  bankId = bank.body.id;
  adminToken = await firstSignIn(adminEmail);
  const operatorEmail = `his-op-${tag}@example.com`;
  await call('POST', '/bank/users', adminToken, {
    email: operatorEmail,
    displayName: 'History Operator',
    role: 'bank_operator',
    password: FIRST_PASSWORD,
  });
  operatorToken = await firstSignIn(operatorEmail);
  await call('PATCH', '/bank/profile', adminToken, {
    alerts: { emails: [`his-${tag}@example.com`], afterMinutes: 60 },
  });
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('status notes and history', () => {
  it('keeps who changed the status and why, and puts the reason in the alert email', async () => {
    const atm = await newAtm();
    const changed = await call('PATCH', `/bank/atms/${atm.id}`, operatorToken, {
      status: 'out_of_service',
      statusNote: '  Card reader jammed  ',
    });
    expect(changed.status).toBe(200);
    // The status is a few moments old.
    const since = Date.parse(changed.body.statusSince);
    expect(Date.now() - since).toBeLessThan(60_000);

    const history = await call('GET', `/bank/atms/${atm.id}/history?days=7`, adminToken);
    expect(history.status).toBe(200);
    expect(history.body.daily).toHaveLength(7);
    expect(history.body.items[0]).toMatchObject({
      status: 'out_of_service',
      note: 'Card reader jammed',
      changedBy: 'History Operator',
      planned: false,
      endedAt: null,
    });
    expect(history.body.items[1]).toMatchObject({ status: 'operational' });

    const audit = await call('GET', '/bank/audit?action=atm.updated', adminToken);
    expect(audit.body.items[0].meta).toMatchObject({ note: 'Card reader jammed' });

    await backdate(atm.id, 2);
    const mails: Mail[] = [];
    await runAlerts(async (mail) => void mails.push(mail));
    const ours = mails.find((mail) => mail.subject.startsWith(bankName));
    expect(ours?.text).toContain('Reason: Card reader jammed');
  });

  it('keeps no note without a status change, and counts planned time apart', async () => {
    const atm = await newAtm();
    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, {
      activeLanes: 2,
      statusNote: 'Ignored',
    });
    await call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, {
      startsAt: new Date().toISOString(),
      endsAt: inMinutes(60),
      note: 'Software update',
    });
    const history = (await call('GET', `/bank/atms/${atm.id}/history`, adminToken)).body;
    expect(history.days).toBe(30);
    expect(history.items[0]).toMatchObject({ planned: true, note: 'Software update' });
    expect(history.items[1]).toMatchObject({ status: 'operational', note: null });
    // Working, then planned: availability stays at 100%.
    expect(history.availability).toBe(100);
  });

  it('refuses other periods and other banks’ ATMs', async () => {
    const atm = await newAtm();
    expect((await call('GET', `/bank/atms/${atm.id}/history?days=12`, adminToken)).status).toBe(400);
    expect((await call('GET', `/bank/atms/not-an-id/history`, adminToken)).status).toBe(404);
    const other = await pool.query(`SELECT id FROM atms WHERE bank_id <> $1 LIMIT 1`, [bankId]);
    expect((await call('GET', `/bank/atms/${other.rows[0].id}/history`, adminToken)).status).toBe(
      404,
    );
  });

  it('keeps the note on a bulk status change', async () => {
    const [a, b] = [await newAtm(), await newAtm()];
    const done = await call('POST', '/bank/atms/status', operatorToken, {
      atmIds: [a.id, b.id],
      status: 'temporarily_unavailable',
      note: 'Power cut in Zomba',
    });
    expect(done.body).toEqual({ updated: 2, unchanged: 0 });
    for (const atm of [a, b]) {
      const history = (await call('GET', `/bank/atms/${atm.id}/history?days=7`, adminToken)).body;
      expect(history.items[0]).toMatchObject({ note: 'Power cut in Zomba' });
    }
  });
});

describe('maintenance for many ATMs', () => {
  it('plans one window for all, or for none when one is already planned', async () => {
    const [a, b, c] = [await newAtm(), await newAtm(), await newAtm()];
    const planned = await call('POST', '/bank/maintenance', operatorToken, {
      atmIds: [a.id, b.id],
      startsAt: inMinutes(60),
      endsAt: inMinutes(120),
      note: 'Planned power cut',
    });
    expect(planned.status).toBe(201);
    expect(planned.body).toEqual({ planned: 2 });
    const list = (await call('GET', '/bank/maintenance', adminToken)).body.items;
    expect(list.filter((w: { note: string }) => w.note === 'Planned power cut')).toHaveLength(2);

    const clash = await call('POST', '/bank/maintenance', operatorToken, {
      atmIds: [b.id, c.id],
      startsAt: inMinutes(90),
      endsAt: inMinutes(150),
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toContain(`History ATM`);
    const forC = (await call('GET', `/bank/atms/${c.id}/maintenance`, adminToken)).body.items;
    expect(forC).toHaveLength(0);

    const unknown = await call('POST', '/bank/maintenance', operatorToken, {
      atmIds: [randomUUID()],
      startsAt: inMinutes(60),
      endsAt: inMinutes(120),
    });
    expect(unknown.status).toBe(404);
  });

  it('starts at once when the window starts now', async () => {
    const [a, b] = [await newAtm(), await newAtm()];
    await call('POST', '/bank/maintenance', adminToken, {
      atmIds: [a.id, b.id],
      startsAt: new Date().toISOString(),
      endsAt: inMinutes(30),
    });
    for (const atm of [a, b]) {
      expect((await call('GET', `/bank/atms/${atm.id}`, adminToken)).body.status).toBe(
        'maintenance',
      );
    }
  });
});

describe('alerts in the back office', () => {
  it('shows an outage after the alert time, unread until seen, and when it works again', async () => {
    const atm = await newAtm();
    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, {
      status: 'out_of_cash',
      statusNote: 'Cash run late',
    });
    const before = (await call('GET', '/bank/alerts', operatorToken)).body;
    expect(before.items.find((item: { atmId: string }) => item.atmId === atm.id)).toBeUndefined();

    await backdate(atm.id, 2);
    const down = (await call('GET', '/bank/alerts', operatorToken)).body;
    const item = down.items.find((i: { atmId: string }) => i.atmId === atm.id);
    expect(item).toMatchObject({ kind: 'down', status: 'out_of_cash', note: 'Cash run late', unread: true });
    expect(down.unread).toBeGreaterThan(0);

    expect((await call('POST', '/bank/alerts/seen', operatorToken)).status).toBe(204);
    const seen = (await call('GET', '/bank/alerts', operatorToken)).body;
    expect(seen.unread).toBe(0);
    // Seen by one person only.
    expect((await call('GET', '/bank/alerts', adminToken)).body.unread).toBeGreaterThan(0);

    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'operational' });
    const back = (await call('GET', '/bank/alerts', operatorToken)).body;
    const restored = back.items.find((i: { atmId: string }) => i.atmId === atm.id);
    expect(restored).toMatchObject({ kind: 'restored', unread: true });
    expect(back.items.filter((i: { atmId: string }) => i.atmId === atm.id)).toHaveLength(1);
  });

  it('shows nothing for planned maintenance', async () => {
    const atm = await newAtm();
    await call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, {
      startsAt: new Date().toISOString(),
      endsAt: inMinutes(240),
    });
    await backdate(atm.id, 3);
    const items = (await call('GET', '/bank/alerts', adminToken)).body.items;
    expect(items.find((i: { atmId: string }) => i.atmId === atm.id)).toBeUndefined();
  });
});

describe('monthly report email', () => {
  it('sends last month’s PDF once, and not when turned off', async () => {
    const atm = await newAtm();
    // History from before last month, so that there is something to report.
    await backdate(atm.id, 24 * 70);

    const mails: Mail[] = [];
    const send = async (mail: Mail) => void mails.push(mail);
    await runMonthlyReports(send, () => {}, 0);
    const ours = mails.filter((mail) => mail.subject.startsWith(bankName));
    expect(ours).toHaveLength(1);
    expect(ours[0]!.subject).toMatch(/ATM report for \w+ \d{4}$/);
    expect(ours[0]!.to).toEqual([`his-${tag}@example.com`]);
    const pdf = ours[0]!.attachments![0]!;
    expect(pdf.filename).toMatch(new RegExp(`^his-${tag}-atm-report-\\d{4}-\\d{2}\\.pdf$`));
    expect(pdf.content.subarray(0, 5).toString()).toBe('%PDF-');

    mails.length = 0;
    await runMonthlyReports(send, () => {}, 0);
    expect(mails.filter((mail) => mail.subject.startsWith(bankName))).toHaveLength(0);

    const profile = await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: [`his-${tag}@example.com`], afterMinutes: 60, monthlyReport: false },
    });
    expect(profile.body.alerts.monthlyReport).toBe(false);
    await pool.query(`UPDATE banks SET monthly_report_sent_for = NULL WHERE id = $1`, [bankId]);
    await runMonthlyReports(send, () => {}, 0);
    expect(mails.filter((mail) => mail.subject.startsWith(bankName))).toHaveLength(0);
  });
});

describe('planned maintenance in the public API', () => {
  it('shows the next window without the note', async () => {
    const atm = await newAtm();
    const startsAt = inMinutes(24 * 60);
    await call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, {
      startsAt,
      endsAt: inMinutes(25 * 60),
      note: 'Internal note',
    });
    const res = await call('GET', `/public/atms/${atm.id}`);
    expect(res.status).toBe(200);
    expect(res.body.plannedMaintenance).toEqual({
      startsAt: startsAt.replace(/\.\d{3}Z$/, 'Z'),
      endsAt: expect.stringMatching(/Z$/),
    });
    expect(JSON.stringify(res.body)).not.toContain('Internal note');

    const other = await newAtm();
    expect((await call('GET', `/public/atms/${other.id}`)).body.plannedMaintenance).toBeNull();
  });
});
