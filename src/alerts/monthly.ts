/**
 * @module alerts/monthly
 * @layer service
 * @description Last month's report (the same PDF as on the Reports page), sent on the 1st of each
 * month to the bank's alert addresses. Like the weekly summary, each bank is sent on its own and
 * the month is stored once the email went out.
 */

import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { escapeHtml, type SendMail } from '../mail/mailer.js';
import { monthlyReportPdf, monthName } from '../reports/monthly-pdf.js';

/** Reports go out from this local hour on the 1st. */
const SEND_FROM_HOUR = 6;

type DueBank = {
  id: string;
  name: string;
  slug: string;
  emails: string[];
  month: string;
  recorded_since: Date | null;
};

/** Banks whose report for last month is due; with an id, only that bank, locked for sending. */
const DUE = (lock: boolean) => `
  WITH m AS (
    SELECT (date_trunc('month', now() AT TIME ZONE $1) - interval '1 month')::date AS first,
           now() AT TIME ZONE $1 >= date_trunc('month', now() AT TIME ZONE $1)
             + $2 * interval '1 hour' AS due
  )
  SELECT b.id, b.name, b.slug, b.alert_emails AS emails, to_char(m.first, 'YYYY-MM') AS month,
         (SELECT MIN(recorded_at) FROM atm_status_history h WHERE h.bank_id = b.id)
           AS recorded_since
  FROM banks b, m
  WHERE m.due AND b.status = 'active' AND b.monthly_report
    AND cardinality(b.alert_emails) > 0
    AND (b.monthly_report_sent_for IS NULL OR b.monthly_report_sent_for < m.first)
    ${lock ? 'AND b.id = $3 FOR UPDATE OF b SKIP LOCKED' : 'ORDER BY b.name'}`;

function render(bankName: string, month: string) {
  const link = config.backOfficeUrl ? `${config.backOfficeUrl}/reports` : null;
  const intro = `Attached is ${bankName}'s ATM report for ${monthName(month)}.`;
  const footer =
    'You get this email because your address is on the alert list in the ATM Locator back office. ' +
    'An administrator can turn the monthly report off there.';
  const text = [intro, '', ...(link ? [`More in the back office: ${link}`, ''] : []), footer].join(
    '\n',
  );
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">
    <p>${escapeHtml(intro)}</p>
    ${link ? `<p><a href="${escapeHtml(link)}">More in the back office</a></p>` : ''}
    <p style="color:#777;font-size:12px">${escapeHtml(footer)}</p></div>`;
  return { text, html };
}

/** Sends the reports that are due, one bank at a time. Returns how many went out and failed. */
export async function runMonthlyReports(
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
        if (!bank) return false;
        const [year, month] = bank.month.split('-').map(Number) as [number, number];
        const monthEnds = Date.UTC(year, month, 1);
        // A bank with no history before the month ended has nothing to report.
        const hasData = bank.recorded_since != null && bank.recorded_since.getTime() < monthEnds;
        if (hasData) {
          await send({
            to: bank.emails,
            subject: `${bank.name}: ATM report for ${monthName(bank.month)}`,
            ...render(bank.name, bank.month),
            attachments: [
              {
                filename: `${bank.slug}-atm-report-${bank.month}.pdf`,
                content: await monthlyReportPdf(bank.id, bank.month),
                contentType: 'application/pdf',
              },
            ],
          });
        }
        await tx.query(`UPDATE banks SET monthly_report_sent_for = $2 WHERE id = $1`, [
          bank.id,
          `${bank.month}-01`,
        ]);
        return hasData;
      });
      if (went) sent += 1;
    } catch (error) {
      failed += 1;
      log(`Monthly report for ${candidate.name} failed; trying again next run`, error);
    }
  }
  return { sent, failed };
}
