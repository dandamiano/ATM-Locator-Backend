/**
 * @module reports/monthly-pdf
 * @layer service
 * @description A one-page summary of one calendar month for a bank's management meetings:
 * availability, repairs and queue reports against the month before, causes of downtime, the ATMs
 * that were down longest and the longest queues.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { bankDashboard } from './dashboard.js';

const TEAL = '#0f5c5c';
const INK = '#1f2a2a';
const MUTED = '#5f6b6b';
const LINE = '#dfe5e5';
const GOOD = '#1b7f4b';
const BAD = '#b3261e';

/** Fixed colours per cause, the same as in the back office. */
const CAUSES: Record<string, { name: string; color: string }> = {
  out_of_cash: { name: 'Out of cash', color: '#d98400' },
  out_of_service: { name: 'Out of service', color: '#c62828' },
  maintenance: { name: 'Maintenance', color: '#2f6fd6' },
  temporarily_unavailable: { name: 'Temporarily unavailable', color: '#7b2fa8' },
};

export function duration(seconds: number | null): string {
  if (seconds == null) return '-';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

export const monthName = (month: string) =>
  new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${month}-01T00:00:00Z`),
  );

type Change = { text: string; color: string } | null;

const SAME = { text: 'Same as the month before', color: MUTED };

/** Availability: "+2.1 pts on the month before", green when higher. */
function pointsChange(now: number | null, before: number | null): Change {
  if (now == null || before == null) return null;
  const delta = Math.round((now - before) * 10) / 10;
  if (delta === 0) return SAME;
  return {
    text: `${delta > 0 ? '+' : '-'}${Math.abs(delta)} pts on the month before`,
    color: delta > 0 ? GOOD : BAD,
  };
}

/** Average outage: "3 h 54 min shorter than the month before", green when shorter. */
function durationChange(now: number | null, before: number | null): Change {
  if (now == null || before == null) return null;
  const delta = now - before;
  if (Math.abs(delta) < 60) return SAME;
  return {
    text: `${duration(Math.abs(delta))} ${delta < 0 ? 'shorter' : 'longer'} than the month before`,
    color: delta < 0 ? GOOD : BAD,
  };
}

/** Counts that are neither good nor bad in themselves: "+12% on the month before", in grey. */
function countChange(now: number, before: number): Change {
  if (before === 0) return null;
  const delta = Math.round(((now - before) / before) * 100);
  if (delta === 0) return SAME;
  return { text: `${delta > 0 ? '+' : '-'}${Math.abs(delta)}% on the month before`, color: MUTED };
}

async function bankOf(bankId: string) {
  const { rows } = await pool.query<{
    name: string;
    logo_object_key: string | null;
    brand_color: string | null;
  }>(`SELECT name, logo_object_key, brand_color FROM banks WHERE id = $1`, [bankId]);
  const bank = rows[0];
  if (!bank) throw new AppError('not_found', 'Bank not found');
  // PDFs can show PNG logos; an SVG logo is left out.
  let logo: Buffer | null = null;
  if (bank.logo_object_key?.toLowerCase().endsWith('.png')) {
    logo = await readFile(join(config.objectStoreDir, bank.logo_object_key)).catch(() => null);
  }
  return { name: bank.name, color: bank.brand_color ?? TEAL, logo };
}

export async function monthlyReportPdf(bankId: string, month: string): Promise<Buffer> {
  const [bank, data] = await Promise.all([bankOf(bankId), bankDashboard(bankId, { month })]);

  const doc = new PDFDocument({ size: 'A4', margin: 44, info: { Title: `${bank.name} ATM report ${monthName(month)}` } });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk) => chunks.push(chunk as Buffer));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;

  // Header: logo, bank, month.
  let y = doc.page.margins.top;
  if (bank.logo) {
    try {
      doc.image(bank.logo, left, y, { fit: [44, 44] });
    } catch {
      // A damaged logo file does not stop the report.
    }
  }
  const textLeft = bank.logo ? left + 56 : left;
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text(bank.name, textLeft, y + 2);
  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(11)
    .text(`ATM report · ${monthName(month)}`, textLeft, y + 25);
  y += 58;
  doc.rect(left, y, width, 3).fill(bank.color);
  y += 18;

  // Four figures, each with the change against the month before.
  const before = data.previous;
  const reports = data.busyHours.reduce((all, hour) => all + hour.reportCount, 0);
  const figures = [
    {
      label: 'Availability',
      value: data.availability == null ? '-' : `${data.availability}%`,
      note: 'of the time in service',
      change: pointsChange(data.availability, before.availability),
    },
    {
      label: 'Repairs',
      value: data.repairs.count.toLocaleString('en-GB'),
      note: 'outages solved',
      change: countChange(data.repairs.count, before.repairs.count),
    },
    {
      label: 'Average outage',
      value: duration(data.repairs.averageSeconds),
      note: 'from fault to working',
      change: durationChange(data.repairs.averageSeconds, before.repairs.averageSeconds),
    },
    {
      label: 'Queue reports',
      value: reports.toLocaleString('en-GB'),
      note: 'received from staff',
      change: countChange(reports, before.reportCount),
    },
  ];
  const gap = 10;
  const boxWidth = (width - gap * 3) / 4;
  figures.forEach((figure, index) => {
    const x = left + index * (boxWidth + gap);
    doc.roundedRect(x, y, boxWidth, 84, 8).lineWidth(1).strokeColor(LINE).stroke();
    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(figure.label, x + 12, y + 11);
    // Long values such as "12 h 54 min" are made smaller to fit the box.
    doc.font('Helvetica-Bold').fontSize(20);
    const size = doc.widthOfString(figure.value) > boxWidth - 24 ? 15 : 20;
    doc.fillColor(INK).fontSize(size).text(figure.value, x + 12, y + 25 + (20 - size) / 2);
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(figure.note, x + 12, y + 51, {
      width: boxWidth - 24,
    });
    if (figure.change) {
      doc
        .fillColor(figure.change.color)
        .fontSize(8)
        .text(figure.change.text, x + 12, y + 64, { width: boxWidth - 24 });
    }
  });
  y += 104;

  const heading = (text: string) => {
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(text, left, y);
    y += 20;
  };

  // Availability per day.
  heading('Availability per day');
  const chartHeight = 90;
  const days = data.dailyAvailability;
  const step = width / Math.max(days.length, 1);
  const barWidth = Math.max(Math.min(step - 3, 14), 2);
  doc.strokeColor(LINE).lineWidth(0.5);
  for (const level of [0, 50, 100]) {
    const lineY = y + chartHeight - (level / 100) * chartHeight;
    doc.moveTo(left + 22, lineY).lineTo(left + width, lineY).stroke();
    doc.fillColor(MUTED).font('Helvetica').fontSize(7).text(`${level}%`, left, lineY - 3);
  }
  const plotLeft = left + 26;
  const plotStep = (width - 26) / Math.max(days.length, 1);
  days.forEach((day, index) => {
    if (day.percent == null) return;
    const height = (day.percent / 100) * chartHeight;
    const x = plotLeft + index * plotStep + (plotStep - barWidth) / 2;
    doc.roundedRect(x, y + chartHeight - height, barWidth, height, 1.5).fill(bank.color);
  });
  doc.fillColor(MUTED).fontSize(7);
  for (const index of [0, Math.floor(days.length / 2), days.length - 1]) {
    const day = days[index];
    if (!day) continue;
    doc.text(day.date.slice(8), plotLeft + index * plotStep, y + chartHeight + 4, {
      width: plotStep,
      align: 'center',
    });
  }
  y += chartHeight + 30;

  // Two columns: causes and longest downtime, then queues.
  const columnWidth = (width - 24) / 2;
  const table = (
    x: number,
    title: string,
    rows: Array<{ name: string; value: string; color?: string }>,
    empty: string,
  ) => {
    let rowY = y;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(title, x, rowY);
    rowY += 22;
    if (rows.length === 0) {
      doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(empty, x, rowY);
      return rowY + 16;
    }
    for (const row of rows) {
      if (row.color) doc.circle(x + 4, rowY + 4.5, 3.5).fill(row.color);
      const nameLeft = row.color ? x + 14 : x;
      doc
        .fillColor(INK)
        .font('Helvetica')
        .fontSize(9.5)
        .text(row.name, nameLeft, rowY, { width: columnWidth - 110 - (nameLeft - x), lineBreak: false, ellipsis: true });
      doc.text(row.value, x + columnWidth - 110, rowY, { width: 110, align: 'right' });
      rowY += 6 + 12;
      doc.moveTo(x, rowY - 6).lineTo(x + columnWidth, rowY - 6).strokeColor(LINE).lineWidth(0.5).stroke();
    }
    return rowY;
  };

  const totalDown = data.downtimeByStatus.reduce((all, cause) => all + cause.seconds, 0);
  const leftEnd = table(
    left,
    'Why ATMs were out of action',
    data.downtimeByStatus.map((cause) => ({
      name: CAUSES[cause.status]?.name ?? cause.status,
      color: CAUSES[cause.status]?.color,
      value: `${duration(cause.seconds)} · ${totalDown ? Math.round((cause.seconds / totalDown) * 100) : 0}%`,
    })),
    'No ATM was out of action.',
  );
  const rightEnd = table(
    left + columnWidth + 24,
    'Most time out of action',
    data.mostDowntime.map((atm) => ({ name: atm.name, value: duration(atm.downSeconds) })),
    'No ATM was out of action.',
  );
  y = Math.max(leftEnd, rightEnd) + 18;

  const peak = [...data.busyHours].sort((a, b) => b.averageQueue - a.averageQueue).slice(0, 3);
  const queuesEnd = table(
    left,
    'Longest queues',
    data.busiestAtms.map((atm) => ({
      name: atm.name,
      value: `${atm.averageQueue.toLocaleString('en-GB')} people`,
    })),
    'Not enough queue reports.',
  );
  const hoursEnd = table(
    left + columnWidth + 24,
    'Busiest hours',
    peak.map((hour) => ({
      name: `${String(hour.hour).padStart(2, '0')}:00 - ${String(hour.hour + 1).padStart(2, '0')}:00`,
      value: `${hour.averageQueue.toLocaleString('en-GB')} in the queue`,
    })),
    'Not enough queue reports.',
  );
  y = Math.max(queuesEnd, hoursEnd);

  // Footer.
  const generated = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: config.reportTimeZone,
  }).format(new Date());
  const notes = [
    `Made by ATM Locator on ${generated}. Times are ${config.reportTimeZone} time.`,
    data.recordedSince && data.recordedSince > `${month}-01`
      ? `Status history is recorded from ${data.recordedSince.slice(0, 10)}, so earlier days have no figures.`
      : null,
    data.plannedMaintenanceSeconds > 0
      ? `Planned maintenance (${duration(data.plannedMaintenanceSeconds)}) is not counted as downtime.`
      : null,
  ].filter(Boolean);
  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(7.5)
    .text(notes.join(' '), left, doc.page.height - doc.page.margins.bottom - 14, { width, lineBreak: false });

  doc.end();
  return done;
}
