/**
 * Planned maintenance, changing the status of many ATMs at once, a bank's own audit log and the
 * weekly summary, on a bank of its own.
 * Needs a migrated and seeded database; leaves its test bank behind.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { runAlerts } from '../src/alerts/job.js';
import { runWeeklySummaries, weekName } from '../src/alerts/weekly.js';
import { pool } from '../src/db/pool.js';
import type { Mail } from '../src/mail/mailer.js';
import { runMaintenance } from '../src/maintenance/service.js';

const PASSWORD = 'ChangeMe123!';
const FIRST_PASSWORD = 'FirstPass1!';
const tag = randomUUID().slice(0, 8);
const bankName = `Planning Bank ${tag}`;

let app: Awaited<ReturnType<typeof buildApp>>;
let adminToken: string;
let operatorToken: string;
let bankId: string;

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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

/** Signs in with the first password and chooses the usual one. */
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
    siteCode: `PLN-${tag}-${atmCount}`,
    name: `Planning ATM ${atmCount}`,
    town: 'Blantyre',
    lat: -15.78,
    lng: 35.0,
  });
  expect(created.status).toBe(201);
  return created.body as { id: string };
}

const statusOf = async (atmId: string) =>
  (await call('GET', `/bank/atms/${atmId}`, adminToken)).body.status as string;

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  const platformToken = (await login('platform@atmlocator.mw')).body.accessToken;
  const adminEmail = `pln-admin-${tag}@example.com`;
  const bank = await call('POST', '/platform/banks', platformToken, {
    name: bankName,
    slug: `pln-${tag}`,
    admin: { email: adminEmail, displayName: 'Planning Admin', password: FIRST_PASSWORD },
  });
  bankId = bank.body.id;
  adminToken = await firstSignIn(adminEmail);
  const operatorEmail = `pln-op-${tag}@example.com`;
  await call('POST', '/bank/users', adminToken, {
    email: operatorEmail,
    role: 'bank_operator',
    password: FIRST_PASSWORD,
  });
  operatorToken = await firstSignIn(operatorEmail);
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('planned maintenance', () => {
  it('puts the ATM under maintenance at once, sends no alert, and gives the status back', async () => {
    const atm = await newAtm();
    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'out_of_cash' });

    const planned = await call('POST', `/bank/atms/${atm.id}/maintenance`, operatorToken, {
      startsAt: new Date().toISOString(),
      endsAt: inMinutes(180),
      note: 'New cash cassettes',
    });
    expect(planned.status).toBe(201);
    expect(planned.body).toMatchObject({ state: 'in_progress', note: 'New cash cassettes' });
    expect(await statusOf(atm.id)).toBe('maintenance');

    // Hours of planned maintenance: no alert, and no downtime.
    await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: [`pln-${tag}@example.com`], afterMinutes: 30 },
    });
    await pool.query(
      `UPDATE atm_status_history SET started_at = now() - interval '3 hours',
              recorded_at = now() - interval '3 hours'
       WHERE atm_id = $1 AND ended_at IS NULL`,
      [atm.id],
    );
    const sent: Mail[] = [];
    await runAlerts(async (mail) => {
      sent.push(mail);
    });
    expect(sent.filter((mail) => mail.subject.includes(bankName))).toHaveLength(0);

    const dashboard = (await call('GET', '/bank/reports/dashboard?days=1', adminToken)).body;
    expect(dashboard.downtimeByStatus.find((row: { status: string }) => row.status === 'maintenance'))
      .toBeUndefined();
    expect(dashboard.plannedMaintenanceSeconds).toBeGreaterThan(3 * 3600 - 60);
    expect(dashboard.plannedMaintenance).toEqual([
      expect.objectContaining({ atmId: atm.id, state: 'in_progress' }),
    ]);
    expect(dashboard.outages.find((row: { atmId: string }) => row.atmId === atm.id)).toBeUndefined();

    // Ending it early gives back the status from before.
    const ended = await call(
      'DELETE',
      `/bank/atms/${atm.id}/maintenance/${planned.body.id}`,
      adminToken,
    );
    expect(ended.status).toBe(204);
    expect(await statusOf(atm.id)).toBe('out_of_cash');
    const list = (await call('GET', `/bank/atms/${atm.id}/maintenance`, adminToken)).body.items;
    expect(list[0]).toMatchObject({ state: 'done', createdBy: expect.any(String) });
  });

  it('starts and ends windows on time, and leaves a status someone changed alone', async () => {
    const atm = await newAtm();
    const later = await call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, {
      startsAt: inMinutes(60),
      endsAt: inMinutes(120),
    });
    expect(later.body.state).toBe('planned');
    expect(await statusOf(atm.id)).toBe('operational');

    await pool.query(
      `UPDATE atm_maintenance SET starts_at = now() - interval '1 minute' WHERE id = $1`,
      [later.body.id],
    );
    await runMaintenance();
    expect(await statusOf(atm.id)).toBe('maintenance');

    await pool.query(`UPDATE atm_maintenance SET ends_at = now() WHERE id = $1`, [later.body.id]);
    await runMaintenance();
    expect(await statusOf(atm.id)).toBe('operational');

    // Someone sets a status during the window: it stays when the window ends.
    const second = await call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, {
      startsAt: new Date().toISOString(),
      endsAt: inMinutes(60),
    });
    expect(await statusOf(atm.id)).toBe('maintenance');
    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'out_of_service' });
    await pool.query(`UPDATE atm_maintenance SET ends_at = now() WHERE id = $1`, [second.body.id]);
    await runMaintenance();
    expect(await statusOf(atm.id)).toBe('out_of_service');
  });

  it('checks the times, refuses overlaps and cancels windows that have not started', async () => {
    const atm = await newAtm();
    const plan = (startsAt: string, endsAt: string) =>
      call('POST', `/bank/atms/${atm.id}/maintenance`, adminToken, { startsAt, endsAt });

    expect((await plan(inMinutes(120), inMinutes(60))).status).toBe(400);
    expect((await plan(inMinutes(-120), inMinutes(60))).status).toBe(400);
    expect((await plan(inMinutes(60), inMinutes(60 + 8 * 24 * 60))).status).toBe(400);

    const first = await plan(inMinutes(60), inMinutes(180));
    expect(first.status).toBe(201);
    const overlap = await plan(inMinutes(120), inMinutes(240));
    expect(overlap.status).toBe(409);

    expect(
      (await call('DELETE', `/bank/atms/${atm.id}/maintenance/${first.body.id}`, adminToken))
        .status,
    ).toBe(204);
    const list = (await call('GET', `/bank/atms/${atm.id}/maintenance`, adminToken)).body.items;
    expect(list[0]).toMatchObject({ state: 'cancelled' });
    expect((await plan(inMinutes(120), inMinutes(240))).status).toBe(201);

    expect((await call('GET', '/bank/atms/not-an-id/maintenance', adminToken)).status).toBe(404);
    const upcoming = (await call('GET', '/bank/maintenance', operatorToken)).body.items;
    expect(upcoming.some((row: { atmId: string }) => row.atmId === atm.id)).toBe(true);
  });
});

describe('status of many ATMs', () => {
  it('changes only those that differ, logs each, and refuses other banks’ ATMs', async () => {
    const one = await newAtm();
    const two = await newAtm();
    const set = (atmIds: string[], status: string, token = operatorToken) =>
      call('POST', '/bank/atms/status', token, { atmIds, status });

    await call('PATCH', `/bank/atms/${two.id}`, adminToken, { status: 'out_of_cash' });
    const result = await set([one.id, two.id], 'out_of_cash');
    expect(result.body).toEqual({ updated: 1, unchanged: 1 });
    expect(await statusOf(one.id)).toBe('out_of_cash');

    expect((await set([one.id], 'broken')).status).toBe(400);
    expect((await set([], 'operational')).status).toBe(400);
    const foreign = await pool.query<{ id: string }>(
      `SELECT id FROM atms WHERE bank_id <> $1 LIMIT 1`,
      [bankId],
    );
    expect((await set([one.id, foreign.rows[0]!.id], 'operational')).status).toBe(404);
    expect(await statusOf(one.id)).toBe('out_of_cash');

    const log = await call(
      'GET',
      `/bank/audit?action=atm.updated&pageSize=100`,
      adminToken,
    );
    const bulk = log.body.items.filter(
      (event: { entityId: string; meta: { bulk?: boolean } }) =>
        event.entityId === one.id && event.meta.bulk,
    );
    expect(bulk).toHaveLength(1);
  });
});

describe('bank audit log', () => {
  it('shows a bank admin only their own bank, and no one else at the bank', async () => {
    const page = await call('GET', '/bank/audit?pageSize=100', adminToken);
    expect(page.status).toBe(200);
    expect(page.body.total).toBeGreaterThan(0);
    expect(page.body.items.every((event: { bankId: string }) => event.bankId === bankId)).toBe(true);
    expect(page.body.items.some((event: { action: string }) => event.action === 'bank.created'))
      .toBe(true);

    const filtered = await call('GET', '/bank/audit?action=atm.created', adminToken);
    expect(filtered.body.items.every((event: { action: string }) => event.action === 'atm.created'))
      .toBe(true);
    expect((await call('GET', '/bank/audit', operatorToken)).status).toBe(403);
  });
});

describe('weekly summary', () => {
  it('names the week', () => {
    expect(weekName('2026-12-07')).toBe('7–13 Dec');
    expect(weekName('2026-12-28')).toBe('28 Dec – 3 Jan');
  });

  it('goes out once a week to the alert addresses, unless turned off', async () => {
    const saved = await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: [`week-${tag}@example.com`], afterMinutes: 120, weeklySummary: true },
    });
    expect(saved.body.alerts.weeklySummary).toBe(true);
    // History from before last week, so that last week has figures.
    await pool.query(
      `UPDATE atm_status_history SET recorded_at = now() - interval '15 days',
              started_at = now() - interval '15 days'
       WHERE bank_id = $1 AND recorded_at > now() - interval '15 days'
         AND id IN (SELECT MIN(id) FROM atm_status_history WHERE bank_id = $1 GROUP BY atm_id)`,
      [bankId],
    );

    const sent: Mail[] = [];
    const send = async (mail: Mail) => {
      sent.push(mail);
    };
    const mine = () => sent.filter((mail) => mail.subject.startsWith(bankName));
    await runWeeklySummaries(send, () => {}, 0);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]!.to).toEqual([`week-${tag}@example.com`]);
    expect(mine()[0]!.subject).toMatch(/your ATMs in the week of/);
    expect(mine()[0]!.text).toMatch(/Availability: /);

    await runWeeklySummaries(send, () => {}, 0);
    expect(mine()).toHaveLength(1);

    // Turned off: nothing, even for a week not yet sent.
    await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: [`week-${tag}@example.com`], afterMinutes: 120, weeklySummary: false },
    });
    await pool.query(`UPDATE banks SET weekly_summary_sent_for = NULL WHERE id = $1`, [bankId]);
    await runWeeklySummaries(send, () => {}, 0);
    expect(mine()).toHaveLength(1);
  });

  it('tries a bank again when sending fails', async () => {
    await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: [`week-${tag}@example.com`], afterMinutes: 120, weeklySummary: true },
    });
    const failing = async (mail: Mail) => {
      if (mail.subject.startsWith(bankName)) throw new Error('mail server down');
    };
    const result = await runWeeklySummaries(failing, () => {}, 0);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    const row = await pool.query(`SELECT weekly_summary_sent_for FROM banks WHERE id = $1`, [bankId]);
    expect(row.rows[0].weekly_summary_sent_for).toBeNull();
  });
});
