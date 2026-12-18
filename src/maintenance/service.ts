/**
 * @module maintenance/service
 * @layer service
 * @description Planned maintenance windows. When a window starts, the ATM is put under maintenance
 * and its status row is marked as planned; when it ends, the ATM gets its earlier status back.
 * Planned rows count neither as downtime nor in availability, and send no alert.
 *
 * Someone who changes the status during the window takes over: the window then ends without
 * changing the status again.
 */

import { pool, withTransaction, type DbClient } from '../db/pool.js';
import { writeAudit } from '../audit/log.js';
import { AppError } from '../http/errors.js';

/** A window may start this much in the past, so that "now" in a form is accepted. */
const START_GRACE_MIN = 10;
export const MAX_WINDOW_DAYS = 7;
export const MAX_AHEAD_DAYS = 90;

type WindowRow = {
  id: string;
  atm_id: string;
  atm_name: string;
  site_code: string;
  starts_at: Date;
  ends_at: Date;
  note: string;
  created_at: Date;
  created_by_name: string | null;
  cancelled_at: Date | null;
  begun_at: Date | null;
  finished_at: Date | null;
};

function stateOf(row: WindowRow) {
  if (row.cancelled_at) return 'cancelled';
  if (row.finished_at) return row.begun_at ? 'done' : 'skipped';
  return row.begun_at ? 'in_progress' : 'planned';
}

const toDto = (row: WindowRow) => ({
  id: String(row.id),
  atmId: row.atm_id,
  atmName: row.atm_name,
  siteCode: row.site_code,
  startsAt: row.starts_at.toISOString(),
  endsAt: row.ends_at.toISOString(),
  // A window ended early or cancelled shows when that was.
  endedAt: (row.finished_at ?? row.cancelled_at)?.toISOString() ?? null,
  note: row.note,
  state: stateOf(row),
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
});

const SELECT = `
  SELECT m.id, m.atm_id, a.name AS atm_name, a.site_code, m.starts_at, m.ends_at, m.note,
         m.created_at, u.display_name AS created_by_name, m.cancelled_at, m.begun_at, m.finished_at
  FROM atm_maintenance m
  JOIN atms a ON a.id = m.atm_id
  LEFT JOIN users u ON u.id = m.created_by`;

/** An ATM's windows: those still to come or running, and those of the last 30 days. */
export async function listForAtm(bankId: string, atmId: string) {
  const { rows } = await pool.query<WindowRow>(
    `${SELECT}
     WHERE m.bank_id = $1 AND m.atm_id = $2
       AND (m.finished_at IS NULL AND m.cancelled_at IS NULL OR m.ends_at > now() - interval '30 days')
     ORDER BY m.starts_at DESC
     LIMIT 50`,
    [bankId, atmId],
  );
  return rows.map(toDto);
}

/** The bank's running windows and those that start within `days`. */
export async function listUpcoming(bankId: string, days = 7) {
  const { rows } = await pool.query<WindowRow>(
    `${SELECT}
     WHERE m.bank_id = $1 AND a.retired_at IS NULL
       AND m.cancelled_at IS NULL AND m.finished_at IS NULL
       AND m.starts_at < now() + $2 * interval '1 day'
     ORDER BY m.starts_at, a.name`,
    [bankId, days],
  );
  return rows.map(toDto);
}

type PlanInput = { startsAt: string; endsAt: string; note?: string };

/** The window's times, once checked. */
function timesOf(input: PlanInput) {
  const starts = new Date(input.startsAt);
  const ends = new Date(input.endsAt);
  const now = Date.now();
  if (ends <= starts) throw new AppError('validation_error', 'The end must be after the start');
  if (starts.getTime() < now - START_GRACE_MIN * 60_000) {
    throw new AppError('validation_error', 'The start is in the past');
  }
  if (starts.getTime() > now + MAX_AHEAD_DAYS * 86_400_000) {
    throw new AppError('validation_error', `Plan at most ${MAX_AHEAD_DAYS} days ahead`);
  }
  if (ends.getTime() - starts.getTime() > MAX_WINDOW_DAYS * 86_400_000) {
    throw new AppError('validation_error', `A window can last at most ${MAX_WINDOW_DAYS} days`);
  }
  return { starts, ends };
}

export const MAX_PLAN_ATMS = 200;

/**
 * The same window for many ATMs, e.g. all ATMs of a town during a planned power cut. Either all are
 * planned or none: an ATM that already has maintenance in that time stops the whole plan.
 */
export async function planWindows(
  bankId: string,
  actorUserId: string,
  atmIds: string[],
  input: PlanInput,
) {
  const { starts, ends } = timesOf(input);
  const ids = [...new Set(atmIds)];
  await withTransaction(async (tx) => {
    const atms = await tx.query(
      `SELECT id FROM atms WHERE id = ANY($1::uuid[]) AND bank_id = $2 AND retired_at IS NULL
       ORDER BY id FOR UPDATE`,
      [ids, bankId],
    );
    if (atms.rowCount !== ids.length) {
      throw new AppError('not_found', 'Some of these ATMs were not found. Reload and try again.');
    }
    const { rows: busy } = await tx.query<{ name: string }>(
      `SELECT DISTINCT a.name FROM atm_maintenance m JOIN atms a ON a.id = m.atm_id
       WHERE m.atm_id = ANY($1::uuid[]) AND m.cancelled_at IS NULL AND m.finished_at IS NULL
         AND m.starts_at < $3 AND m.ends_at > $2
       ORDER BY a.name`,
      [ids, starts, ends],
    );
    if (busy.length > 0) {
      const names = busy.slice(0, 3).map((row) => row.name).join(', ');
      const more = busy.length > 3 ? ` and ${busy.length - 3} more` : '';
      throw new AppError(
        'conflict',
        `Already planned in that time: ${names}${more}. Leave ${busy.length === 1 ? 'it' : 'them'} out and try again.`,
      );
    }
    const note = input.note?.trim() ?? '';
    await tx.query(
      `INSERT INTO atm_maintenance (atm_id, bank_id, starts_at, ends_at, note, created_by)
       SELECT id, $2, $3, $4, $5, $6 FROM unnest($1::uuid[]) AS id`,
      [ids, bankId, starts, ends, note, actorUserId],
    );
    for (const atmId of ids) {
      await writeAudit(tx, {
        actorUserId,
        bankId,
        action: 'atm.maintenance_planned',
        entityType: 'atm',
        entityId: atmId,
        meta: { startsAt: starts.toISOString(), endsAt: ends.toISOString(), bulk: true },
      });
    }
  });
  await runMaintenance();
  return { planned: ids.length };
}

export async function planWindow(
  bankId: string,
  actorUserId: string,
  atmId: string,
  input: PlanInput,
) {
  const { starts, ends } = timesOf(input);
  const id = await withTransaction(async (tx) => {
    const atm = await tx.query(
      `SELECT id FROM atms WHERE id = $1 AND bank_id = $2 AND retired_at IS NULL FOR UPDATE`,
      [atmId, bankId],
    );
    if (atm.rowCount === 0) throw new AppError('not_found', 'ATM not found');
    const overlap = await tx.query(
      `SELECT 1 FROM atm_maintenance
       WHERE atm_id = $1 AND cancelled_at IS NULL AND finished_at IS NULL
         AND starts_at < $3 AND ends_at > $2`,
      [atmId, starts, ends],
    );
    if ((overlap.rowCount ?? 0) > 0) {
      throw new AppError('conflict', 'This ATM already has maintenance planned in that time');
    }
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO atm_maintenance (atm_id, bank_id, starts_at, ends_at, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [atmId, bankId, starts, ends, input.note?.trim() ?? '', actorUserId],
    );
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: 'atm.maintenance_planned',
      entityType: 'atm',
      entityId: atmId,
      meta: { startsAt: starts.toISOString(), endsAt: ends.toISOString() },
    });
    return rows[0]!.id;
  });

  // A window that starts now takes effect at once, not at the next run.
  await runMaintenance();
  const { rows } = await pool.query<WindowRow>(`${SELECT} WHERE m.id = $1`, [id]);
  return toDto(rows[0]!);
}

/** Cancels a window that has not started, or ends a running one now. */
export async function stopWindow(bankId: string, actorUserId: string, atmId: string, id: string) {
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<MaintenanceRow>(
      `SELECT id, atm_id, bank_id, previous_status, begun_at
       FROM atm_maintenance
       WHERE id = $1 AND bank_id = $2 AND atm_id = $3
         AND cancelled_at IS NULL AND finished_at IS NULL
       FOR UPDATE`,
      [id, bankId, atmId],
    );
    const row = rows[0];
    if (!row) throw new AppError('not_found', 'This maintenance has already ended');
    if (row.begun_at) {
      await finish(tx, row);
    } else {
      await tx.query(`UPDATE atm_maintenance SET cancelled_at = now() WHERE id = $1`, [id]);
    }
    await writeAudit(tx, {
      actorUserId,
      bankId,
      action: row.begun_at ? 'atm.maintenance_ended' : 'atm.maintenance_cancelled',
      entityType: 'atm',
      entityId: atmId,
    });
  });
}

type MaintenanceRow = {
  id: string;
  atm_id: string;
  bank_id: string;
  previous_status: string | null;
  begun_at: Date | null;
};

/**
 * Gives the ATM `status` with a fresh status row, also when the status stays the same (the trigger
 * starts a new row only on a change), and marks that row as planned or not.
 */
async function switchStatus(tx: DbClient, atmId: string, status: string, plannedId: string | null) {
  const { rows } = await tx.query<{ status: string; bank_id: string }>(
    `SELECT status, bank_id FROM atms WHERE id = $1 FOR UPDATE`,
    [atmId],
  );
  const atm = rows[0]!;
  if (atm.status !== status) {
    await tx.query(`UPDATE atms SET status = $2, updated_at = now() WHERE id = $1`, [atmId, status]);
  } else {
    await tx.query(
      `UPDATE atm_status_history SET ended_at = clock_timestamp()
       WHERE atm_id = $1 AND ended_at IS NULL`,
      [atmId],
    );
    await tx.query(
      `INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at)
       VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp())`,
      [atmId, atm.bank_id, status],
    );
  }
  await tx.query(
    `UPDATE atm_status_history SET planned_id = $2 WHERE atm_id = $1 AND ended_at IS NULL`,
    [atmId, plannedId],
  );
  return atm.status;
}

async function begin(tx: DbClient, row: MaintenanceRow) {
  const previous = await switchStatus(tx, row.atm_id, 'maintenance', row.id);
  await tx.query(
    `UPDATE atm_maintenance SET begun_at = now(), previous_status = $2 WHERE id = $1`,
    [row.id, previous],
  );
  await writeAudit(tx, {
    bankId: row.bank_id,
    action: 'atm.maintenance_started',
    entityType: 'atm',
    entityId: row.atm_id,
    meta: { changes: { status: { from: previous, to: 'maintenance' } } },
  });
}

/** Gives the earlier status back, unless someone changed the status during the window. */
async function finish(tx: DbClient, row: MaintenanceRow) {
  const open = await tx.query<{ planned_id: string | null; status: string }>(
    `SELECT h.planned_id, a.status
     FROM atms a
     LEFT JOIN atm_status_history h ON h.atm_id = a.id AND h.ended_at IS NULL
     WHERE a.id = $1 AND a.retired_at IS NULL`,
    [row.atm_id],
  );
  const current = open.rows[0];
  if (current && String(current.planned_id) === String(row.id)) {
    const back = row.previous_status ?? 'operational';
    await switchStatus(tx, row.atm_id, back, null);
    await writeAudit(tx, {
      bankId: row.bank_id,
      action: 'atm.maintenance_finished',
      entityType: 'atm',
      entityId: row.atm_id,
      meta: { changes: { status: { from: 'maintenance', to: back } } },
    });
  }
  await tx.query(`UPDATE atm_maintenance SET finished_at = now() WHERE id = $1`, [row.id]);
}

/**
 * Starts the windows that are due and ends those that are over. Rows are claimed with
 * FOR UPDATE SKIP LOCKED, so that two API instances do not both act on one window.
 */
export async function runMaintenance() {
  return withTransaction(async (tx) => {
    const due = await tx.query<MaintenanceRow & { ends_at: Date; retired: boolean }>(
      `SELECT m.id, m.atm_id, m.bank_id, m.previous_status, m.begun_at, m.ends_at,
              a.retired_at IS NOT NULL AS retired
       FROM atm_maintenance m
       JOIN atms a ON a.id = m.atm_id
       WHERE m.cancelled_at IS NULL AND m.finished_at IS NULL
         AND (m.begun_at IS NULL AND m.starts_at <= now() OR m.ends_at <= now())
       ORDER BY m.starts_at
       FOR UPDATE OF m SKIP LOCKED`,
    );
    let started = 0;
    let finished = 0;
    for (const row of due.rows) {
      const over = row.ends_at.getTime() <= Date.now();
      if (!row.begun_at && (over || row.retired)) {
        // Missed while the server was down, or the ATM was retired: nothing to do any more.
        await tx.query(`UPDATE atm_maintenance SET finished_at = now() WHERE id = $1`, [row.id]);
      } else if (!row.begun_at) {
        await begin(tx, row);
        started += 1;
      } else {
        await finish(tx, row);
        finished += 1;
      }
    }
    return { started, finished };
  });
}

/** Runs `runMaintenance` every minute, never two at once. Returns a stop function. */
export function startMaintenance(log: (message: string, error?: unknown) => void) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { started, finished } = await runMaintenance();
      if (started || finished) log(`Planned maintenance: ${started} started, ${finished} ended`);
    } catch (error) {
      log('Planned maintenance check failed; trying again next run', error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60_000);
  void tick();
  return () => clearInterval(timer);
}
