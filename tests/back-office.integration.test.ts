/**
 * Back office rules, on a bank of its own so the seeded bank is never suspended or edited.
 * Needs a migrated and seeded database; leaves its test bank behind, suspended.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';

const PASSWORD = 'ChangeMe123!';
const FIRST_PASSWORD = 'FirstPass1!';
const tag = randomUUID().slice(0, 8);
const adminEmail = `admin-${tag}@example.com`;

let app: Awaited<ReturnType<typeof buildApp>>;
let platformToken: string;
let adminToken: string;
let bankId: string;
let atmId: string;

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body !== undefined && { payload: body as object }),
  });
  const isJson = String(res.headers['content-type']).includes('json');
  return { status: res.statusCode, body: isJson ? res.json() : res.rawPayload };
}

const login = (email: string, password = PASSWORD) =>
  call('POST', '/auth/login', undefined, { email, password });

/** Replaces the password an administrator set, and returns a token. */
async function activate(email: string, firstPassword: string, password = PASSWORD) {
  const token = (await login(email, firstPassword)).body.accessToken;
  const body = { currentPassword: firstPassword, newPassword: password };
  expect((await call('POST', '/auth/password', token, body)).status).toBe(204);
  return token as string;
}

const auditOf = async () =>
  (await call('GET', `/platform/audit?bankId=${bankId}&pageSize=100`, platformToken)).body
    .items as Array<Record<string, any>>;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  platformToken = (await login('platform@atmlocator.mw')).body.accessToken;
  const bank = await call('POST', '/platform/banks', platformToken, {
    name: `Test Bank ${tag}`,
    slug: `test-${tag}`,
    admin: { email: adminEmail, displayName: 'Test Admin', password: FIRST_PASSWORD },
  });
  bankId = bank.body.id;
  adminToken = await activate(adminEmail, FIRST_PASSWORD);
  const atm = await call('POST', '/bank/atms', adminToken, {
    siteCode: `T-${tag}`,
    name: 'Test ATM',
    lat: -13.96,
    lng: 33.77,
    services: { cash_withdrawal: true },
  });
  atmId = atm.body.id;
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('audit trail', () => {
  it('records who changed what, with names', async () => {
    const patch = { status: 'out_of_cash', name: 'Test ATM' };
    expect((await call('PATCH', `/bank/atms/${atmId}`, adminToken, patch)).status).toBe(200);
    // Nothing changes, so nothing is recorded.
    await call('PATCH', `/bank/atms/${atmId}`, adminToken, patch);

    const events = await auditOf();
    const updates = events.filter((e) => e.action === 'atm.updated');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      actorName: 'Test Admin',
      entityName: 'Test ATM',
      meta: { changes: { status: { from: 'operational', to: 'out_of_cash' } } },
    });
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(['bank.created', 'auth.login', 'atm.created']),
    );
  });

  it('can be filtered by action and person', async () => {
    const find = async (filters: string) =>
      (await call('GET', `/platform/audit?bankId=${bankId}&pageSize=100&${filters}`, platformToken))
        .body.items as Array<Record<string, any>>;

    const added = await find('action=atm.created');
    expect(added.map((e) => e.action)).toEqual(['atm.created']);
    expect((await find('actor=test%20ADM')).every((e) => e.actorName === 'Test Admin')).toBe(true);
    expect((await find(`actor=${encodeURIComponent(adminEmail)}`)).length).toBeGreaterThan(0);
    expect(await find('actor=%25')).toEqual([]);
    expect(await find('actor=nobody-at-all')).toEqual([]);
  });

  it('records user changes without secrets', async () => {
    const user = await call('POST', '/bank/users', adminToken, {
      email: `ops-${tag}@example.com`,
      displayName: 'Test Ops',
      role: 'bank_operator',
      password: PASSWORD,
    });
    expect(user.status).toBe(201);
    const listed = async () =>
      (await call('GET', '/bank/users', adminToken)).body.users.find(
        (u: { id: string }) => u.id === user.body.id,
      );
    expect(await listed()).toMatchObject({ mustChangePassword: true, lastSignInAt: null });
    await call('PATCH', `/bank/users/${user.body.id}`, adminToken, {
      role: 'bank_admin',
      password: 'AnotherPass1!',
    });
    const opsToken = await activate(`ops-${tag}@example.com`, 'AnotherPass1!');
    const signedIn = await listed();
    expect(signedIn.mustChangePassword).toBe(false);
    expect(Date.now() - Date.parse(signedIn.lastSignInAt)).toBeLessThan(60_000);
    expect((await call('GET', '/bank/atms', opsToken)).status).toBe(200);

    await call('DELETE', `/bank/users/${user.body.id}`, adminToken);
    // The token is still valid for hours, but the account is not.
    expect((await call('GET', '/bank/atms', opsToken)).status).toBe(401);

    const events = (await auditOf()).filter((e) => e.entityId === user.body.id);
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(['user.created', 'user.updated', 'user.deactivated']),
    );
    expect(events.find((e) => e.action === 'user.updated')!.meta).toEqual({
      changes: { role: { from: 'bank_operator', to: 'bank_admin' } },
      passwordReset: true,
    });
    expect(JSON.stringify(events)).not.toContain('AnotherPass1!');
  });
});

describe('bank onboarding', () => {
  const bankCount = async () =>
    (await call('GET', '/platform/banks', platformToken)).body.banks.length;
  const addAdmin = (id: string, token: string, admin: object) =>
    call('POST', `/platform/banks/${id}/admins`, token, admin);

  it('creates neither bank nor administrator when the email is taken', async () => {
    const before = await bankCount();
    const res = await call('POST', '/platform/banks', platformToken, {
      name: 'Half a bank',
      slug: `half-${tag}`,
      admin: { email: adminEmail, password: PASSWORD },
    });
    expect(res.status).toBe(409);
    expect(await bankCount()).toBe(before);
  });

  it('lets only platform admins add an administrator, who can then sign in', async () => {
    const email = `second-${tag}@example.com`;
    const admin = { email, displayName: 'Second Admin', password: PASSWORD };
    expect((await addAdmin(bankId, adminToken, admin)).status).toBe(403);
    expect((await addAdmin(randomUUID(), platformToken, admin)).status).toBe(404);
    expect((await addAdmin('nope', platformToken, admin)).status).toBe(404);
    expect((await addAdmin(bankId, platformToken, { ...admin, password: 'short' })).status).toBe(400);

    const created = await addAdmin(bankId, platformToken, admin);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ email, role: 'bank_admin', status: 'active' });

    const session = await login(email);
    expect(session.body.user.bankId).toBe(bankId);
    const { banks } = (await call('GET', '/platform/banks', platformToken)).body;
    expect(banks.find((b: { id: string }) => b.id === bankId).adminCount).toBe(2);
  });
});

describe('brand colour', () => {
  it('is saved, audited, checked and reset', async () => {
    const patch = (brandColor: unknown) =>
      call('PATCH', '/bank/profile', adminToken, { brandColor });

    expect((await patch('#0A7D4B')).body.brandColor).toBe('#0a7d4b');
    expect((await patch('green')).status).toBe(400);
    // Renaming leaves the colour alone.
    const renamed = await call('PATCH', '/bank/profile', adminToken, { name: `Test ${tag}` });
    expect(renamed.body).toMatchObject({ name: `Test ${tag}`, brandColor: '#0a7d4b' });
    expect((await patch(null)).body.brandColor).toBeNull();

    const changes = (await auditOf())
      .filter((e) => e.action === 'bank.updated')
      .map((e) => e.meta.changes);
    expect(changes).toContainEqual({ brandColor: { from: null, to: '#0a7d4b' } });
  });
});

describe('conflicts', () => {
  it('explains a duplicate email and site code', async () => {
    const user = await call('POST', '/bank/users', adminToken, {
      email: adminEmail,
      role: 'bank_operator',
      password: PASSWORD,
    });
    expect(user.status).toBe(409);
    expect(user.body.error.message).toMatch(/email is already in use/);

    const atm = await call('POST', '/bank/atms', adminToken, {
      siteCode: `t-${tag}`,
      name: 'Copy',
      lat: 0,
      lng: 0,
    });
    expect(atm.status).toBe(409);
    expect(atm.body.error.message).toMatch(/site code is already in use/);
  });
});

describe('own password', () => {
  it('needs the current password and a long enough new one', async () => {
    const change = (currentPassword: string, newPassword: string) =>
      call('POST', '/auth/password', adminToken, { currentPassword, newPassword });

    expect((await change('wrong', 'NewPassword1!')).status).toBe(400);
    expect((await change(PASSWORD, 'short')).status).toBe(400);
    expect((await change(PASSWORD, 'NewPassword1!')).status).toBe(204);
    expect((await login(adminEmail)).status).toBe(401);
    expect((await login(adminEmail, 'NewPassword1!')).status).toBe(200);
    expect((await change('NewPassword1!', PASSWORD)).status).toBe(204);
  });
});

describe('password set by an administrator', () => {
  const email = `forced-${tag}@example.com`;
  const atms = (token: string) => call('GET', '/bank/atms', token);
  const change = (token: string, currentPassword: string, newPassword: string) =>
    call('POST', '/auth/password', token, { currentPassword, newPassword });

  it('has to be replaced before anything else, also after a reset', async () => {
    const user = await call('POST', '/bank/users', adminToken, {
      email,
      role: 'bank_operator',
      password: FIRST_PASSWORD,
    });
    const first = await login(email, FIRST_PASSWORD);
    expect(first.body.user).toMatchObject({ email, mustChangePassword: true });
    const token = first.body.accessToken;

    const blocked = await atms(token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.details).toEqual({ reason: 'password_change_required' });

    expect((await change(token, FIRST_PASSWORD, FIRST_PASSWORD)).status).toBe(400);
    expect((await atms(token)).status).toBe(403);
    expect((await change(token, FIRST_PASSWORD, PASSWORD)).status).toBe(204);
    expect((await atms(token)).status).toBe(200);
    expect((await login(email)).body.user.mustChangePassword).toBe(false);

    const edit = (patch: object) => call('PATCH', `/bank/users/${user.body.id}`, adminToken, patch);
    await edit({ displayName: 'Renamed' });
    expect((await atms(token)).status).toBe(200);
    await edit({ password: 'ResetPass1!' });
    // A reset signs the person out everywhere; the new password has to be replaced first.
    expect((await atms(token)).status).toBe(401);
    const again = await login(email, 'ResetPass1!');
    expect(again.body.user.mustChangePassword).toBe(true);
    expect((await atms(again.body.accessToken)).status).toBe(403);
  });

  it('does not apply to a password an administrator sets for themselves', async () => {
    const { id } = (await login(adminEmail)).body.user;
    await call('PATCH', `/bank/users/${id}`, adminToken, { password: PASSWORD });
    expect((await login(adminEmail)).body.user.mustChangePassword).toBe(false);
    expect((await atms(adminToken)).status).toBe(200);
  });
});

describe('queue report for a period', () => {
  it('counts only reports inside the period', async () => {
    for (const [count, at] of [
      [4, '2026-03-02T08:00:00Z'],
      [7, '2026-03-02T09:00:00Z'],
      [9, '2026-03-05T09:00:00Z'],
    ]) {
      await pool.query(
        `INSERT INTO queue_observations (id, atm_id, source, count, observed_at, client_event_id)
         VALUES ($1,$2,'human_report',$3,$4,$5)`,
        [randomUUID(), atmId, count, at, randomUUID()],
      );
    }
    const report = async (from: string, to: string) =>
      (
        await call(
          'GET',
          `/bank/reports/queue-compliance?from=${from}&to=${to}`,
          adminToken,
        )
      ).body.sites[0];

    expect(await report('2026-03-02T00:00:00Z', '2026-03-02T23:59:59Z')).toMatchObject({
      siteCode: `T-${tag.toUpperCase()}`,
      compliance: 'ok',
      reportCount: 2,
      averageQueue: 5.5,
      lastObservationAt: '2026-03-02T09:00:00.000Z',
    });
    expect(await report('2026-03-03T00:00:00Z', '2026-03-03T23:59:59Z')).toMatchObject({
      compliance: 'missing',
      reportCount: 0,
      averageQueue: null,
      lastObservationAt: null,
    });
    const bad = await call('GET', '/bank/reports/queue-compliance?from=nope', adminToken);
    expect(bad.status).toBe(400);
  });
});

describe('dashboard history', () => {
  const dashboard = async (token = adminToken, days = 7) =>
    (await call('GET', `/bank/reports/dashboard?days=${days}`, token)).body;
  const rowsOf = async (id: string) =>
    (
      await pool.query(
        `SELECT status, started_at, ended_at FROM atm_status_history WHERE atm_id = $1 ORDER BY id`,
        [id],
      )
    ).rows;
  const setStatus = (status: string) =>
    call('PATCH', `/bank/atms/${atmId}`, adminToken, { status });

  it('records status changes, but not other edits', async () => {
    await setStatus('operational');
    const before = (await rowsOf(atmId)).length;
    await call('PATCH', `/bank/atms/${atmId}`, adminToken, { activeLanes: 3 });
    await setStatus('out_of_cash');
    const rows = await rowsOf(atmId);
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-2).ended_at).toEqual(rows.at(-1).started_at);
    expect(rows.at(-1)).toMatchObject({ status: 'out_of_cash', ended_at: null });
  });

  it('counts an outage with several statuses as one, and measures the repair', async () => {
    await pool.query(`DELETE FROM atm_status_history WHERE atm_id = $1`, [atmId]);
    await pool.query(
      `INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at, ended_at)
       SELECT $1, $2, s, now() - f * interval '1 hour', now() - f * interval '1 hour',
              now() - t * interval '1 hour'
       FROM (VALUES ('operational', 48, 36), ('out_of_cash', 36, 30), ('maintenance', 30, 24),
                    ('operational', 24, 6), ('out_of_service', 6, NULL)) v (s, f, t)`,
      [atmId, bankId],
    );
    const body = await dashboard();
    expect(body.availability).toBeCloseTo(62.5, 0); // 30 of 48 hours
    expect(body.repairs).toEqual({ count: 1, averageSeconds: 12 * 3600 });
    const outage = body.outages.find((o: any) => o.atmId === atmId);
    expect(Date.now() - Date.parse(outage.since)).toBeCloseTo(6 * 3600_000, -5);
    expect(body.mostDowntime[0]).toMatchObject({ atmId });
    expect(Math.abs(body.mostDowntime[0].downSeconds - 18 * 3600)).toBeLessThan(60);
    expect(body.dailyAvailability).toHaveLength(7);
    expect(body.dailyAvailability[0].percent).toBeNull();
    const cause = (status: string) =>
      body.downtimeByStatus.find((c: { status: string }) => c.status === status).seconds;
    for (const status of ['out_of_cash', 'maintenance', 'out_of_service']) {
      expect(Math.abs(cause(status) - 6 * 3600)).toBeLessThan(60);
    }
    // Two days of history do not cover the week before, so nothing is compared.
    expect(body.previous.availability).toBeNull();
    expect(body.previous.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('does not claim to know when an outage began before recording', async () => {
    await pool.query(
      `UPDATE atm_status_history SET started_at = NULL WHERE atm_id = $1 AND ended_at IS NULL`,
      [atmId],
    );
    expect((await dashboard()).outages).toContainEqual({ atmId, since: null });
  });

  it('compares with the period before, once it is fully recorded', async () => {
    await pool.query(`DELETE FROM atm_status_history WHERE atm_id = $1`, [atmId]);
    await pool.query(
      `INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at)
       VALUES ($1, $2, 'operational', now() - interval '20 days', now() - interval '20 days')`,
      [atmId, bankId],
    );
    await pool.query(
      `INSERT INTO queue_observations (id, atm_id, source, count, observed_at, client_event_id)
       VALUES ($1, $2, 'human_report', 3, now() - interval '10 days', $3)`,
      [randomUUID(), atmId, randomUUID()],
    );
    const { previous } = await dashboard();
    expect(previous.availability).toBe(100);
    expect(previous.reportCount).toBeGreaterThanOrEqual(1);
    expect(previous.repairs).toEqual({ count: 0, averageSeconds: null });
  });

  it('shows a bank only its own ATMs and checks the period', async () => {
    const other = (await login('admin@nbm.mw')).body.accessToken;
    expect(JSON.stringify(await dashboard(other))).not.toContain(atmId);
    expect((await call('GET', '/bank/reports/dashboard?days=8', adminToken)).status).toBe(400);
    const today = await dashboard(adminToken, 1);
    expect(today.days).toBe(1);
    expect(today.dailyAvailability).toHaveLength(1);
    expect((await dashboard(adminToken, 3)).dailyAvailability).toHaveLength(3);
    expect((await call('GET', '/bank/reports/dashboard', platformToken)).status).toBe(403);
    await setStatus('operational');
  });

  it('compares the banks for the platform', async () => {
    const { banks } = (await call('GET', '/platform/dashboard', platformToken)).body;
    expect(banks).toContainEqual(expect.objectContaining({ id: bankId }));
  });
});

describe('CORS', () => {
  it.each(['PUT', 'PATCH', 'DELETE'])('lets a browser on another origin use %s', async (method) => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: `/api/v1/bank/atms/${atmId}`,
      headers: {
        origin: 'https://bank.example.com',
        'access-control-request-method': method,
      },
    });
    expect(String(res.headers['access-control-allow-methods'])).toContain(method);
  });
});

describe('QR sheet', () => {
  it('contains an image', async () => {
    const pdf = await call('GET', `/bank/atms/${atmId}/qr.pdf`, adminToken);
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).toString('latin1')).toContain('/Subtype /Image');
  });
});

describe('suspended bank', () => {
  it('blocks staff and API keys until it is reactivated', async () => {
    const key = await call('POST', '/bank/api-keys', adminToken, { label: 'Core' });
    const sync = () =>
      call('PUT', '/integrations/atms/bulk', undefined, { atms: [] }, {
        'x-api-key': key.body.apiKey,
      });
    const setStatus = (status: string) =>
      call('PATCH', `/platform/banks/${bankId}`, platformToken, { status });

    expect((await sync()).status).toBe(200);

    await setStatus('suspended');
    const blocked = await call('GET', '/bank/atms', adminToken);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.message).toMatch(/suspended/);
    expect((await login(adminEmail)).status).toBe(403);
    expect((await login(adminEmail, 'wrong')).status).toBe(401);
    expect((await sync()).status).toBe(403);

    await setStatus('active');
    expect((await call('GET', '/bank/atms', adminToken)).status).toBe(200);
    expect((await sync()).status).toBe(200);

    await setStatus('suspended');
  });
});
