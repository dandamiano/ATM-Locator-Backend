/**
 * Sign-in security (lockout, second step, sessions), alerts, ATM import, the monthly PDF, the
 * public bank branding and API key use, on a bank of its own.
 * Needs a migrated and seeded database; leaves its test bank behind.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { runAlerts } from '../src/alerts/job.js';
import { currentStep, totpCode } from '../src/auth/totp.js';
import { pool } from '../src/db/pool.js';
import type { Mail } from '../src/mail/mailer.js';

const PASSWORD = 'ChangeMe123!';
const FIRST_PASSWORD = 'FirstPass1!';
const tag = randomUUID().slice(0, 8);
const adminEmail = `sec-admin-${tag}@example.com`;
const slug = `sec-${tag}`;

let app: Awaited<ReturnType<typeof buildApp>>;
let platformToken: string;
let adminToken: string;
let bankId: string;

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
  return { status: res.statusCode, body: isJson ? res.json() : res.rawPayload, headers: res.headers };
}

const login = (email: string, password = PASSWORD) =>
  call('POST', '/auth/login', undefined, { email, password });

/** A user of the test bank who has already chosen their own password. */
async function newUser(role = 'bank_operator') {
  const email = `sec-${role}-${randomUUID().slice(0, 6)}@example.com`;
  const created = await call('POST', '/bank/users', adminToken, {
    email,
    role,
    password: FIRST_PASSWORD,
  });
  const token = (await login(email, FIRST_PASSWORD)).body.accessToken;
  await call('POST', '/auth/password', token, {
    currentPassword: FIRST_PASSWORD,
    newPassword: PASSWORD,
  });
  return { id: created.body.id as string, email };
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  platformToken = (await login('platform@atmlocator.mw')).body.accessToken;
  const bank = await call('POST', '/platform/banks', platformToken, {
    name: `Security Bank ${tag}`,
    slug,
    admin: { email: adminEmail, displayName: 'Security Admin', password: FIRST_PASSWORD },
  });
  bankId = bank.body.id;
  const first = (await login(adminEmail, FIRST_PASSWORD)).body.accessToken;
  await call('POST', '/auth/password', first, {
    currentPassword: FIRST_PASSWORD,
    newPassword: PASSWORD,
  });
  adminToken = first;
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('lockout', () => {
  it('locks an account after five wrong passwords, and a reset by an admin unlocks it', async () => {
    const { id, email } = await newUser();
    for (let i = 0; i < 4; i++) expect((await login(email, 'wrong-password')).status).toBe(401);
    const fifth = await login(email, 'wrong-password');
    expect(fifth.status).toBe(401);

    const locked = await login(email);
    expect(locked.status).toBe(429);
    expect(locked.body.error.details).toEqual({ reason: 'account_locked' });
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(800);

    const list = (await call('GET', '/bank/users', adminToken)).body.users;
    expect(list.find((user: { id: string }) => user.id === id).locked).toBe(true);

    await call('PATCH', `/bank/users/${id}`, adminToken, { password: 'ResetPass1!' });
    expect((await login(email, 'ResetPass1!')).status).toBe(200);
  });

  it('forgets earlier mistakes after a good sign-in', async () => {
    const { email } = await newUser();
    for (let i = 0; i < 4; i++) await login(email, 'wrong-password');
    expect((await login(email)).status).toBe(200);
    for (let i = 0; i < 4; i++) await login(email, 'wrong-password');
    expect((await login(email)).status).toBe(200);
  });
});

describe('sessions', () => {
  it('ends a token when its session is signed out', async () => {
    const { email } = await newUser();
    const one = (await login(email)).body.accessToken;
    const two = (await login(email)).body.accessToken;

    const security = await call('GET', '/auth/security', one);
    expect(security.status).toBe(200);
    expect(security.body.sessions.length).toBeGreaterThanOrEqual(2);
    expect(security.body.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);

    expect((await call('POST', '/auth/logout', two)).status).toBe(204);
    expect((await call('GET', '/auth/security', two)).status).toBe(401);
    expect((await call('GET', '/auth/security', one)).status).toBe(200);
  });

  it('signs out everywhere else, and after a password change', async () => {
    const { email } = await newUser();
    const keep = (await login(email)).body.accessToken;
    const other = (await login(email)).body.accessToken;
    const result = await call('POST', '/auth/sessions/sign-out-others', keep);
    expect(result.body.signedOut).toBeGreaterThanOrEqual(1);
    expect((await call('GET', '/auth/security', other)).status).toBe(401);
    expect((await call('GET', '/auth/security', keep)).status).toBe(200);

    const third = (await login(email)).body.accessToken;
    await call('POST', '/auth/password', keep, {
      currentPassword: PASSWORD,
      newPassword: 'AnotherPass1!',
    });
    expect((await call('GET', '/auth/security', third)).status).toBe(401);
    expect((await call('GET', '/auth/security', keep)).status).toBe(200);
  });

  it('can end one session by id, but not another person’s', async () => {
    const a = await newUser();
    const b = await newUser();
    const tokenA = (await login(a.email)).body.accessToken;
    const tokenB = (await login(b.email)).body.accessToken;
    const sessionB = (await call('GET', '/auth/security', tokenB)).body.sessions[0].id;
    expect((await call('DELETE', `/auth/sessions/${sessionB}`, tokenA)).status).toBe(404);
    expect((await call('DELETE', `/auth/sessions/${sessionB}`, tokenB)).status).toBe(204);
    expect((await call('GET', '/auth/security', tokenB)).status).toBe(401);
  });

  it('refuses tokens without a session', async () => {
    const { default: jwt } = await import('jsonwebtoken');
    const { config } = await import('../src/config.js');
    const old = jwt.sign({ sub: randomUUID(), role: 'bank_admin', bank_id: bankId }, config.jwtSecret);
    expect((await call('GET', '/bank/atms', old)).status).toBe(401);
  });
});

describe('two-step sign-in', () => {
  it('is set up with a first code, then asked for at every sign-in', async () => {
    const { id, email } = await newUser();
    const token = (await login(email)).body.accessToken;

    const setup = await call('POST', '/auth/mfa/setup', token);
    expect(setup.status).toBe(200);
    expect(setup.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(setup.body.qrCode).toMatch(/^data:image\/png;base64,/);
    const secret = setup.body.secret as string;

    expect((await call('POST', '/auth/mfa/enable', token, { code: '000000' })).status).toBe(400);
    const enabled = await call('POST', '/auth/mfa/enable', token, {
      code: totpCode(secret, currentStep()),
    });
    expect(enabled.status).toBe(200);
    const recoveryCodes = enabled.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);

    // The password alone gives no token now.
    const first = await login(email);
    expect(first.body).toEqual({ mfaRequired: true, mfaToken: expect.any(String) });
    const mfa = (code: string) =>
      call('POST', '/auth/login/mfa', undefined, { mfaToken: first.body.mfaToken, code });

    // The code used to switch it on was spent; the next one works, once.
    const used = Number(
      (await pool.query(`SELECT totp_last_step FROM users WHERE id = $1`, [id])).rows[0]
        .totp_last_step,
    );
    expect((await mfa(totpCode(secret, used))).status).toBe(400);
    const next = totpCode(secret, used + 1);
    const ok = await mfa(next);
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toEqual(expect.any(String));
    expect((await mfa(next)).status).toBe(400);

    // A recovery code works once, written any way.
    const recovery = recoveryCodes[0]!.toLowerCase().replace('-', ' ');
    expect((await mfa(recovery)).status).toBe(200);
    expect((await mfa(recovery)).status).toBe(400);
    const security = await call('GET', '/auth/security', ok.body.accessToken);
    expect(security.body).toMatchObject({ mfaEnabled: true, recoveryCodesLeft: 9 });

    // The admin sees it in the list, and a reset by the admin turns it off.
    const list = (await call('GET', '/bank/users', adminToken)).body.users;
    expect(list.find((user: { id: string }) => user.id === id).mfaEnabled).toBe(true);
    await call('PATCH', `/bank/users/${id}`, adminToken, { password: 'ResetPass1!' });
    expect((await login(email, 'ResetPass1!')).body.accessToken).toEqual(expect.any(String));
  });

  it('needs the password to be turned off, and counts wrong codes towards the lockout', async () => {
    const { email } = await newUser();
    const token = (await login(email)).body.accessToken;
    const { secret } = (await call('POST', '/auth/mfa/setup', token)).body;
    await call('POST', '/auth/mfa/enable', token, { code: totpCode(secret, currentStep()) });

    const off = (password: string) => call('POST', '/auth/mfa/disable', token, { password });
    expect((await off('wrong-password')).status).toBe(400);
    expect((await off(PASSWORD)).status).toBe(204);
    expect((await login(email)).body.accessToken).toEqual(expect.any(String));

    const again = (await login(email)).body.accessToken;
    const setup = (await call('POST', '/auth/mfa/setup', again)).body;
    await call('POST', '/auth/mfa/enable', again, { code: totpCode(setup.secret, currentStep()) });
    const step = (await login(email)).body.mfaToken;
    for (let i = 0; i < 5; i++) {
      await call('POST', '/auth/login/mfa', undefined, { mfaToken: step, code: '000000' });
    }
    expect((await login(email)).status).toBe(429);
  });
});

describe('API keys', () => {
  it('show when they were last used', async () => {
    const key = (await call('POST', '/bank/api-keys', adminToken, { label: 'Core' })).body;
    const keys = async () =>
      (await call('GET', '/bank/api-keys', adminToken)).body.keys.find(
        (k: { id: string }) => k.id === key.id,
      );
    expect((await keys()).lastUsedAt).toBeNull();
    await call('PUT', '/integrations/atms/bulk', undefined, { atms: [] }, { 'x-api-key': key.apiKey });
    expect((await keys()).lastUsedAt).toEqual(expect.any(String));
  });
});

describe('bank sign-in page', () => {
  it('shows the name and colour of an active bank only', async () => {
    await call('PATCH', '/bank/profile', adminToken, { brandColor: '#123456' });
    const page = await call('GET', `/public/banks/${slug}`);
    expect(page.status).toBe(200);
    expect(page.body).toEqual({
      name: `Security Bank ${tag}`,
      slug,
      logoUrl: null,
      brandColor: '#123456',
    });
    expect((await call('GET', '/public/banks/no-such-bank')).status).toBe(404);
    expect((await call('GET', '/public/banks/bad%20slug')).status).toBe(404);
  });
});

describe('ATM import', () => {
  const row = (code: string, extra: object = {}) => ({
    siteCode: code,
    name: `Imported ${code}`,
    town: 'Lilongwe',
    district: 'Lilongwe',
    region: 'Central',
    lat: -13.97,
    lng: 33.78,
    ...extra,
  });

  it('checks every row and imports all or nothing', async () => {
    const codes = [`IMP-${tag}-1`, `IMP-${tag}-2`];
    const check = await call('POST', '/bank/atms/import', adminToken, {
      dryRun: true,
      atms: codes.map((code) => row(code)),
    });
    expect(check.body).toEqual({ created: 0, valid: 2 });

    const bad = await call('POST', '/bank/atms/import', adminToken, {
      atms: [row(codes[0]!), row(codes[0]!.toLowerCase()), row('BAD CODE'), row(`IMP-${tag}-4`, { lat: 'x', activeLanes: 0 })],
    });
    expect(bad.status).toBe(400);
    const issues = bad.body.error.details.issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ index: 2, field: 'siteCode' }),
        expect.objectContaining({ index: 3, field: 'lat' }),
        expect.objectContaining({ index: 3, field: 'activeLanes' }),
      ]),
    );
    // Shape errors come first; duplicates are only checked once every row is readable.
    const dup = await call('POST', '/bank/atms/import', adminToken, {
      atms: [row(codes[0]!), row(codes[0]!.toLowerCase())],
    });
    expect(dup.body.error.details.issues).toEqual([
      { index: 1, field: 'siteCode', message: 'Same site code as an earlier row' },
    ]);

    const done = await call('POST', '/bank/atms/import', adminToken, {
      atms: codes.map((code) => row(code)),
    });
    expect(done.body).toEqual({ created: 2, valid: 2 });
    const again = await call('POST', '/bank/atms/import', adminToken, { atms: [row(codes[1]!)] });
    expect(again.body.error.details.issues[0].message).toMatch(/already has/);
  });
});

describe('alerts', () => {
  it('emails once when an ATM stays down, and again when it works', async () => {
    const atm = (
      await call('POST', '/bank/atms', adminToken, {
        siteCode: `ALR-${tag}`,
        name: 'Alert ATM',
        town: 'Zomba',
        lat: -15.38,
        lng: 35.32,
      })
    ).body;
    const saved = await call('PATCH', '/bank/profile', adminToken, {
      alerts: { emails: ['Ops@Example.com', 'ops@example.com'], afterMinutes: 60 },
    });
    expect(saved.body.alerts).toMatchObject({ emails: ['ops@example.com'], afterMinutes: 60 });
    expect(typeof saved.body.alerts.mailReady).toBe('boolean');
    expect(
      (await call('PATCH', '/bank/profile', adminToken, { alerts: { emails: [], afterMinutes: 7 } }))
        .status,
    ).toBe(400);

    const sent: Mail[] = [];
    const send = async (mail: Mail) => {
      sent.push(mail);
    };
    const mine = () => sent.filter((mail) => mail.subject.includes(`Security Bank ${tag}`));

    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'out_of_cash' });
    await runAlerts(send);
    expect(mine()).toHaveLength(0);

    // Two hours ago: past the limit.
    const backdate = () =>
      pool.query(
        `UPDATE atm_status_history SET started_at = now() - interval '2 hours',
                recorded_at = now() - interval '2 hours'
         WHERE atm_id = $1 AND ended_at IS NULL`,
        [atm.id],
      );
    await backdate();
    await runAlerts(send);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toMatchObject({ to: ['ops@example.com'] });
    expect(mine()[0]!.subject).toMatch(/Alert ATM is out of action/);
    expect(mine()[0]!.text).toMatch(/out of cash since/);

    // A new cause of the same outage is not a new alert.
    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'out_of_service' });
    await backdate();
    await runAlerts(send);
    expect(mine()).toHaveLength(1);

    await call('PATCH', `/bank/atms/${atm.id}`, adminToken, { status: 'operational' });
    await runAlerts(send);
    expect(mine()).toHaveLength(2);
    expect(mine()[1]!.subject).toMatch(/Alert ATM works again/);
    await runAlerts(send);
    expect(mine()).toHaveLength(2);
  });

  it('tries again when sending fails', async () => {
    const atm = (
      await call('POST', '/bank/atms', adminToken, {
        siteCode: `ALR2-${tag}`,
        name: 'Second Alert ATM',
        town: 'Zomba',
        lat: -15.38,
        lng: 35.32,
        status: 'maintenance',
      })
    ).body;
    await pool.query(
      `UPDATE atm_status_history SET started_at = now() - interval '3 hours',
              recorded_at = now() - interval '3 hours'
       WHERE atm_id = $1 AND ended_at IS NULL`,
      [atm.id],
    );
    await expect(
      runAlerts(async () => {
        throw new Error('mail server down');
      }),
    ).rejects.toThrow('mail server down');
    const sent: Mail[] = [];
    await runAlerts(async (mail) => {
      sent.push(mail);
    });
    expect(sent.some((mail) => mail.text.includes('Second Alert ATM'))).toBe(true);
  });
});

describe('monthly report', () => {
  it('is a PDF for a past or the current month only', async () => {
    const pdf = await call('GET', '/bank/reports/monthly.pdf?month=2026-11', adminToken);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await call('GET', '/bank/reports/monthly.pdf?month=2026-13', adminToken)).status).toBe(400);
    expect((await call('GET', '/bank/reports/monthly.pdf?month=2999-01', adminToken)).status).toBe(400);
  });
});
