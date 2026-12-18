/**
 * @module alerts/weekly
 * @layer service
 * @description A summary of the past week (Monday to Sunday) for each bank, sent on Monday morning
 * to the bank's alert addresses: availability against the week before, repairs, the main cause of
 * downtime, the ATMs that were down longest and the busiest hour.
 *
 * Each bank gets one summary per week: the week is stored once the email went out, and banks are
 * claimed with FOR UPDATE SKIP LOCKED, so that two API instances do not both send it.
 */

import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { escapeHtml, type SendMail } from '../mail/mailer.js';
import { bankDashboard } from '../reports/dashboard.js';
import { duration } from '../reports/monthly-pdf.js';

/** Summaries go out from this local hour on Monday. */
const SEND_FROM_HOUR = 6;

const CAUSE_NAMES: Record<string, string> = {
  out_of_cash: 'out of cash',
  out_of_service: 'out of service',
  maintenance: 'maintenance',
  temporarily_unavailable: 'temporarily unavailable',
};

type Summary = Awaited<ReturnType<typeof bankDashboard>>;

/** "8–14 Dec" or "29 Dec – 4 Jan" for the week from `monday` ("2026-12-07"). */
export function weekName(monday: string) {
  const first = new Date(`${monday}T00:00:00Z`);
  const last = new Date(first.getTime() + 6 * 86_400_000);
  const day = (date: Date, withMonth: boolean) =>
    new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      ...(withMonth && { month: 'short' }),
      timeZone: 'UTC',
    }).format(date);
  return first.getUTCMonth() === last.getUTCMonth()
    ? `${day(first, false)}–${day(last, true)}`
    : `${day(first, true)} – ${day(last, true)}`;
}

function availabilityLine(data: Summary) {
  if (data.availability == null) return 'Availability: no figures yet';
  const before = data.previous.availability;
  if (before == null) return `Availability: ${data.availability}%`;
  const delta = Math.round((data.availability - before) * 10) / 10;
  const change =
    delta === 0 ? 'the same as the week before' : `${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)} pts on the week before`;
  return `Availability: ${data.availability}%, ${change}`;
}

/** The summary as lines of plain text; the HTML version shows the same lines. */
export function summaryLines(data: Summary) {
  const lines = [availabilityLine(data)];
  const { count, averageSeconds } = data.repairs;
  lines.push(
    count === 0
      ? 'Repairs: none'
      : `Repairs: ${count}, taking ${duration(averageSeconds)} on average`,
  );
  lines.push(
    data.outages.length === 0
      ? 'Out of action now: none'
      : `Out of action now: ${data.outages.length} ATM${data.outages.length === 1 ? '' : 's'}`,
  );
  const total = data.downtimeByStatus.reduce((sum, cause) => sum + cause.seconds, 0);
  const main = data.downtimeByStatus[0];
  if (main && total > 0) {
    lines.push(
      `Main cause of downtime: ${CAUSE_NAMES[main.status] ?? main.status} (${Math.round((main.seconds / total) * 100)}% of ${duration(total)})`,
    );
  }
  if (data.mostDowntime.length > 0) {
    lines.push(
      `Down longest: ${data.mostDowntime
        .slice(0, 3)
        .map((atm) => `${atm.name} (${duration(atm.downSeconds)})`)
        .join(', ')}`,
    );
  }
  const busiest = [...data.busyHours].sort((a, b) => b.averageQueue - a.averageQueue)[0];
  if (busiest) {
    lines.push(
      `Busiest hour: ${String(busiest.hour).padStart(2, '0')}:00, ${busiest.averageQueue} people in the queue on average`,
    );
  }
  if (data.plannedMaintenanceSeconds > 0) {
    lines.push(
      `Planned maintenance: ${duration(data.plannedMaintenanceSeconds)}, not counted as downtime`,
    );
  }
  return lines;
}

function render(bankName: string, monday: string, lines: string[]) {
  const link = config.backOfficeUrl ? `${config.backOfficeUrl}/analytics` : null;
  const intro = `How ${bankName}'s ATMs did in the week of ${weekName(monday)}:`;
  const footer =
    'You get this email because your address is on the alert list in the ATM Locator back office. ' +
    'An administrator can turn the weekly summary off there.';
  const text = [
    intro,
    '',
    ...lines.map((line) => `- ${line}`),
    '',
    ...(link ? [`More in the back office: ${link}`, ''] : []),
    footer,
  ].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">
    <p>${escapeHtml(intro)}</p>
    <ul style="padding-left:18px">${lines.map((line) => `<li style="margin:0 0 6px">${escapeHtml(line)}</li>`).join('')}</ul>
    ${link ? `<p><a href="${escapeHtml(link)}">More in the back office</a></p>` : ''}
    <p style="color:#777;font-size:12px">${escapeHtml(footer)}</p></div>`;
  return { text, html };
}

type DueBank = {
  id: string;
  name: string;
  emails: string[];
  monday: string;
  recorded_since: Date | null;
};

/** Banks whose summary for last week is due; with `id`, only that bank, locked for sending. */
const DUE = (lock: boolean) => `
  WITH week AS (
    SELECT (date_trunc('week', now() AT TIME ZONE $1)::date - 7) AS monday,
           now() AT TIME ZONE $1 >= date_trunc('week', now() AT TIME ZONE $1)
             + $2 * interval '1 hour' AS due
  )
  SELECT b.id, b.name, b.alert_emails AS emails, to_char(week.monday, 'YYYY-MM-DD') AS monday,
         (SELECT MIN(recorded_at) FROM atm_status_history h WHERE h.bank_id = b.id)
           AS recorded_since
  FROM banks b, week
  WHERE week.due AND b.status = 'active' AND b.weekly_summary
    AND cardinality(b.alert_emails) > 0
    AND (b.weekly_summary_sent_for IS NULL OR b.weekly_summary_sent_for < week.monday)
    ${lock ? 'AND b.id = $3 FOR UPDATE OF b SKIP LOCKED' : 'ORDER BY b.name'}`;

/**
 * Sends the summaries that are due, one bank at a time: a failed send leaves that bank to be tried
 * again next run without sending the others twice. Returns how many went out and failed.
 */
export async function runWeeklySummaries(
  send: SendMail,
  log: (message: string, error?: unknown) => void = () => {},
  fromHour = SEND_FROM_HOUR,
) {
  const params = [config.reportTimeZone, fromHour];
  const { rows: due } = await pool.query<DueBank>(DUE(false), params);
  let sent = 0;
  let failed = 0;
  for (const candidate of due) {
    try {
      const went = await withTransaction(async (tx) => {
        const bank = (await tx.query<DueBank>(DUE(true), [...params, candidate.id])).rows[0];
        if (!bank) return false; // Another instance has it, or it was just sent.
        const weekEnds = new Date(`${bank.monday}T00:00:00Z`).getTime() + 7 * 86_400_000;
        // A bank with no history in that week has nothing to report.
        const hasData = bank.recorded_since != null && bank.recorded_since.getTime() < weekEnds;
        if (hasData) {
          const data = await bankDashboard(bank.id, { week: bank.monday });
          await send({
            to: bank.emails,
            subject: `${bank.name}: your ATMs in the week of ${weekName(bank.monday)}`,
            ...render(bank.name, bank.monday, summaryLines(data)),
          });
        }
        await tx.query(`UPDATE banks SET weekly_summary_sent_for = $2 WHERE id = $1`, [
          bank.id,
          bank.monday,
        ]);
        return hasData;
      });
      if (went) sent += 1;
    } catch (error) {
      failed += 1;
      log(`Weekly summary for ${candidate.name} failed; trying again next run`, error);
    }
  }
  return { sent, failed };
}
