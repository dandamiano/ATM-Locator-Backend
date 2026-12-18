/**
 * @module alerts/job
 * @layer service
 * @description Emails a bank when an ATM stays out of action longer than the bank chose, and again
 * when it works again. Planned maintenance sends no alert. One email per bank and run lists every ATM, and one outage is reported once,
 * even if its cause changes (e.g. out of cash, then out of service).
 *
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so that two API instances do not send the same
 * email, and marked only when the email went out: a failed send is tried again next run.
 */

import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { escapeHtml, type SendMail } from '../mail/mailer.js';
import { runMonthlyReports } from './monthly.js';
import { runWeeklySummaries } from './weekly.js';

/** Statuses in which customers cannot withdraw cash. */
const OUT_OF_ACTION = ['out_of_service', 'out_of_cash', 'temporarily_unavailable', 'maintenance'];

const STATUS_NAMES: Record<string, string> = {
  operational: 'working',
  out_of_service: 'out of service',
  out_of_cash: 'out of cash',
  temporarily_unavailable: 'temporarily unavailable',
  maintenance: 'under maintenance',
};

type AlertRow = {
  id: string;
  status: string;
  since: Date;
  since_known: boolean;
  atm_id: string;
  atm_name: string;
  site_code: string;
  town: string;
  bank_id: string;
  bank_name: string;
  emails: string[];
  after_minutes: number;
  /** Why the status changed, as the person who changed it wrote. */
  note: string | null;
};

const time = (date: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: config.reportTimeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);

const hoursText = (minutes: number) =>
  minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;

const atmLink = (atmId: string) =>
  config.backOfficeUrl ? `${config.backOfficeUrl}/atm/${atmId}` : null;

function groupByBank(rows: AlertRow[]) {
  const banks = new Map<string, AlertRow[]>();
  for (const row of rows) banks.set(row.bank_id, [...(banks.get(row.bank_id) ?? []), row]);
  return [...banks.values()];
}

/** The same list as plain text and as simple HTML. */
function render(intro: string, rows: AlertRow[], line: (row: AlertRow) => string) {
  const text = [
    intro,
    '',
    ...rows.map((row) => {
      const link = atmLink(row.atm_id);
      return `- ${row.atm_name} (${row.site_code}, ${row.town}): ${line(row)}${link ? `\n  ${link}` : ''}`;
    }),
    '',
    'You get this email because your address is on the alert list in the ATM Locator back office.',
  ].join('\n');
  const items = rows
    .map((row) => {
      const link = atmLink(row.atm_id);
      const name = escapeHtml(row.atm_name);
      return `<li style="margin:0 0 8px"><strong>${link ? `<a href="${escapeHtml(link)}">${name}</a>` : name}</strong>
        <span style="color:#555">${escapeHtml(row.site_code)}, ${escapeHtml(row.town)}</span><br>${escapeHtml(line(row))}</li>`;
    })
    .join('');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">
    <p>${escapeHtml(intro)}</p><ul style="padding-left:18px">${items}</ul>
    <p style="color:#777;font-size:12px">You get this email because your address is on the alert
    list in the ATM Locator back office.</p></div>`;
  return { text, html };
}

/** One outage that changes cause stays one alert: the new row takes over the old row's alert. */
async function carryOver() {
  await pool.query(
    `WITH moved AS (
       UPDATE atm_status_history old SET restored_at = now()
       FROM atm_status_history cur
       WHERE old.alerted_at IS NOT NULL AND old.restored_at IS NULL AND old.ended_at IS NOT NULL
         AND cur.atm_id = old.atm_id AND cur.ended_at IS NULL AND cur.id > old.id
         AND cur.status = ANY($1::text[]) AND cur.planned_id IS NULL
       RETURNING cur.id AS cur_id, old.alerted_at
     )
     UPDATE atm_status_history h SET alerted_at = moved.alerted_at
     FROM moved WHERE h.id = moved.cur_id AND h.alerted_at IS NULL`,
    [OUT_OF_ACTION],
  );
}

const select = (extra = '') => `
  SELECT ${extra} h.id, h.status, COALESCE(h.started_at, h.recorded_at) AS since,
         h.started_at IS NOT NULL AS since_known, h.note,
         a.id AS atm_id, a.name AS atm_name, a.site_code, a.town,
         b.id AS bank_id, b.name AS bank_name, b.alert_emails AS emails,
         b.alert_after_minutes AS after_minutes
  FROM atm_status_history h
  JOIN atms a ON a.id = h.atm_id
  JOIN banks b ON b.id = h.bank_id AND b.status = 'active'`;

async function sendOverdue(send: SendMail) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<AlertRow>(
      `${select()}
       WHERE h.ended_at IS NULL AND h.alerted_at IS NULL AND a.retired_at IS NULL
         AND h.status = ANY($1::text[]) AND h.planned_id IS NULL
         AND cardinality(b.alert_emails) > 0
         AND COALESCE(h.started_at, h.recorded_at) <= now() - b.alert_after_minutes * interval '1 minute'
       ORDER BY b.id, since
       FOR UPDATE OF h SKIP LOCKED`,
      [OUT_OF_ACTION],
    );
    for (const bank of groupByBank(rows)) {
      const first = bank[0]!;
      const count = bank.length;
      const subject =
        count === 1
          ? `${first.atm_name} is out of action`
          : `${count} ATMs are out of action`;
      const intro = `${count === 1 ? 'This ATM has' : 'These ATMs have'} been out of action for more than ${hoursText(first.after_minutes)}:`;
      const body = render(intro, bank, (row) =>
        `${STATUS_NAMES[row.status] ?? row.status} ${row.since_known ? 'since' : 'since at least'} ${time(row.since)}${row.note ? `. Reason: ${row.note}` : ''}`,
      );
      await send({ to: first.emails, subject: `${first.bank_name}: ${subject}`, ...body });
      await tx.query(`UPDATE atm_status_history SET alerted_at = now() WHERE id = ANY($1::bigint[])`, [
        bank.map((row) => row.id),
      ]);
    }
    return rows.length;
  });
}

async function sendRestored(send: SendMail) {
  return withTransaction(async (tx) => {
    // The alerted row has ended; the ATM's current row says how it is now.
    const { rows } = await tx.query<AlertRow & { now_status: string | null; now_since: Date | null }>(
      `${select('cur.status AS now_status, cur.started_at AS now_since,')}
       LEFT JOIN atm_status_history cur ON cur.atm_id = h.atm_id AND cur.ended_at IS NULL
       WHERE h.alerted_at IS NOT NULL AND h.restored_at IS NULL AND h.ended_at IS NOT NULL
       ORDER BY b.id, a.name
       FOR UPDATE OF h SKIP LOCKED`,
    );
    const working = rows.filter((row) => row.now_status === 'operational');
    const nowSince = new Map(working.map((row) => [row.id, row.now_since]));
    for (const bank of groupByBank(working)) {
      const first = bank[0]!;
      const subject =
        bank.length === 1 ? `${first.atm_name} works again` : `${bank.length} ATMs work again`;
      const body = render(
        `${bank.length === 1 ? 'This ATM is' : 'These ATMs are'} working again:`,
        bank,
        (row) => `working since ${time(nowSince.get(row.id) ?? new Date())}`,
      );
      if (first.emails.length > 0) {
        await send({ to: first.emails, subject: `${first.bank_name}: ${subject}`, ...body });
      }
    }
    // Retired ATMs, or banks that emptied their list, are closed without an email.
    const done = rows
      .filter((row) => row.now_status === 'operational' || row.now_status == null)
      .map((row) => row.id);
    if (done.length > 0) {
      await tx.query(`UPDATE atm_status_history SET restored_at = now() WHERE id = ANY($1::bigint[])`, [
        done,
      ]);
    }
    return working.length;
  });
}

/** One run: returns how many ATMs were reported out of action, and how many as working again. */
export async function runAlerts(send: SendMail) {
  await carryOver();
  const restored = await sendRestored(send);
  const alerted = await sendOverdue(send);
  return { alerted, restored };
}

/** Runs `runAlerts`, the weekly summaries and the monthly reports every ALERT_CHECK_SEC, never two at once. Returns a stop function. */
export function startAlerts(send: SendMail, log: (message: string, error?: unknown) => void) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { alerted, restored } = await runAlerts(send);
      if (alerted || restored) log(`Alerts sent: ${alerted} out of action, ${restored} working again`);
      const weekly = await runWeeklySummaries(send, log);
      if (weekly.sent) log(`Weekly summaries sent: ${weekly.sent}`);
      const monthly = await runMonthlyReports(send, log);
      if (monthly.sent) log(`Monthly reports sent: ${monthly.sent}`);
    } catch (error) {
      log('Sending alerts failed; trying again next run', error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, config.alertCheckSec * 1000);
  void tick();
  return () => clearInterval(timer);
}
