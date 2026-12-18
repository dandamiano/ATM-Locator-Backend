/**
 * @module db/demo
 * @layer infra
 * @description Creates a demo bank for presentations: 18 ATMs in Malawian towns, six weeks of
 * status history and queue reports, and staff accounts, so that the dashboard, analytics and the
 * monthly report have something to show. The bank is fictional.
 *
 *   npm run demo                                  # "Lakeshore Bank", slug lakeshore-demo
 *   npm run demo -- --name "Demo Bank" --slug demo-bank --password 'S3cret-Pass!'
 *
 * Writes to the database in DATABASE_URL. Refuses to run when the slug or site codes exist, so it
 * never changes an existing bank. Without --password, a random one is printed once.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { hashSecret } from '../auth/crypto.js';
import { config } from '../config.js';
import { recomputeWait } from '../wait/engine.js';
import { pool, withTransaction } from './pool.js';

const { values: args } = parseArgs({
  options: {
    name: { type: 'string', default: 'Lakeshore Bank' },
    slug: { type: 'string', default: 'lakeshore-demo' },
    prefix: { type: 'string', default: 'LKB' },
    color: { type: 'string', default: '#1d4e89' },
    password: { type: 'string' },
  },
});

const DAYS = 42;

/** Town, district, region, latitude, longitude, and how busy the place is (1 = average). */
const SITES: Array<[string, string, string, string, number, number, number]> = [
  ['City Centre', 'Lilongwe', 'Lilongwe', 'Central', -13.9626, 33.7741, 1.4],
  ['Area 18', 'Lilongwe', 'Lilongwe', 'Central', -13.9502, 33.7889, 1.0],
  ['Old Town', 'Lilongwe', 'Lilongwe', 'Central', -13.9833, 33.7833, 1.3],
  ['Kanengo', 'Lilongwe', 'Lilongwe', 'Central', -13.9028, 33.7917, 0.8],
  ['Area 47', 'Lilongwe', 'Lilongwe', 'Central', -13.9295, 33.7476, 0.9],
  ['Kasungu Boma', 'Kasungu', 'Kasungu', 'Central', -13.0333, 33.4833, 0.7],
  ['Dedza Market', 'Dedza', 'Dedza', 'Central', -14.3779, 34.3332, 0.6],
  ['Salima Road', 'Salima', 'Salima', 'Central', -13.7804, 34.4587, 0.6],
  ['Victoria Avenue', 'Blantyre', 'Blantyre', 'Southern', -15.7861, 35.0058, 1.5],
  ['Limbe', 'Blantyre', 'Blantyre', 'Southern', -15.8167, 35.05, 1.2],
  ['Chichiri', 'Blantyre', 'Blantyre', 'Southern', -15.7983, 35.0231, 1.1],
  ['Ndirande', 'Blantyre', 'Blantyre', 'Southern', -15.7689, 35.0428, 0.9],
  ['Zomba Town', 'Zomba', 'Zomba', 'Southern', -15.385, 35.3188, 0.9],
  ['Mangochi Boma', 'Mangochi', 'Mangochi', 'Southern', -14.4782, 35.2645, 0.7],
  ['Mulanje', 'Mulanje', 'Mulanje', 'Southern', -16.0316, 35.5004, 0.5],
  ['Mzuzu Main', 'Mzuzu', 'Mzimba', 'Northern', -11.4587, 34.0151, 1.1],
  ['Katoto', 'Mzuzu', 'Mzimba', 'Northern', -11.4433, 34.0064, 0.7],
  ['Karonga Boma', 'Karonga', 'Karonga', 'Northern', -9.9333, 33.9333, 0.5],
];

/** Today's statuses: most ATMs work, a few show each problem on the dashboard. */
const NOW_STATUS: Record<number, string> = {
  2: 'out_of_cash',
  9: 'out_of_service',
  13: 'maintenance',
  16: 'out_of_cash',
};

/** Average queue per hour of the day, before the site's own busyness. */
const HOUR_QUEUE: Record<number, number> = {
  7: 2, 8: 4, 9: 5, 10: 5, 11: 7, 12: 9, 13: 8, 14: 5, 15: 6, 16: 8, 17: 7, 18: 3,
};

/** Repeatable pseudo-random numbers, so that every run makes the same bank. */
let seed = 20261;
const random = () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};
const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;

const HOUR = 3600 * 1000;

async function main() {
  const password = args.password ?? `Demo-${randomBytes(6).toString('base64url')}`;
  const slug = args.slug!.toLowerCase();
  const codes = SITES.map((_, i) => `${args.prefix}-${String(i + 1).padStart(3, '0')}`);

  const taken = await pool.query(
    `SELECT 1 FROM banks WHERE slug = $1
     UNION ALL SELECT 1 FROM atms WHERE upper(site_code) = ANY($2)`,
    [slug, codes],
  );
  if (taken.rowCount) {
    throw new Error(`A bank "${slug}" or site codes ${args.prefix}-… exist already. Use --slug and --prefix.`);
  }

  const bankId = randomUUID();
  const passwordHash = await hashSecret(password);
  const pinHash = await hashSecret('1234');
  const now = Date.now();
  const domain = `${slug}.example`;
  const people = [
    { role: 'bank_admin', email: `admin@${domain}`, name: 'Grace Phiri' },
    { role: 'bank_operator', email: `operations@${domain}`, name: 'Daniel Banda' },
    { role: 'bank_operator', email: `cash@${domain}`, name: 'Ruth Mwale' },
    { role: 'queue_reporter', employeeId: `${args.prefix}-R01`, name: 'Peter Chirwa' },
    { role: 'queue_reporter', employeeId: `${args.prefix}-R02`, name: 'Mary Kachingwe' },
  ];

  const atmIds = await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO banks (id, name, slug, status, brand_color, created_at)
       VALUES ($1, $2, $3, 'active', $4, now() - $5 * interval '1 day')`,
      [bankId, args.name, slug, args.color, DAYS + 3],
    );
    for (const person of people) {
      await tx.query(
        `INSERT INTO users (id, bank_id, role, email, employee_id, display_name, password_hash,
                            pin_hash, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')`,
        [
          randomUUID(),
          bankId,
          person.role,
          person.email ?? null,
          person.employeeId ?? null,
          person.name,
          passwordHash,
          person.role === 'queue_reporter' ? pinHash : null,
        ],
      );
    }

    const ids: string[] = [];
    for (const [i, [place, town, district, region, lat, lng]] of SITES.entries()) {
      const id = randomUUID();
      ids.push(id);
      await tx.query(
        `INSERT INTO atms (id, bank_id, site_code, name, region, district, town, lat, lng, status,
                           hours_json, active_lanes, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() - $13 * interval '1 day')`,
        [
          id, bankId, codes[i], `${args.name.split(' ')[0]} ${place}`, region, district, town,
          lat, lng, NOW_STATUS[i] ?? 'operational',
          JSON.stringify({ summary: i % 5 === 0 ? 'Mon-Sat 07:00-19:00' : '24 hours' }),
          i % 4 === 0 ? 2 : 1, DAYS + 2,
        ],
      );
      // The same codes as the seed and the back office; a few ATMs give no mini statements.
      for (const service of ['cash_withdrawal', 'balance_enquiry', 'mini_statement']) {
        await tx.query(`INSERT INTO atm_services (atm_id, service_code, available) VALUES ($1,$2,$3)`, [
          id, service, service !== 'mini_statement' || i % 3 !== 0,
        ]);
      }
      // Mastercard is missing at every fourth ATM; UnionPay is recorded only where it works.
      for (const brand of ['visa', 'mastercard', 'unionpay', 'natswitch']) {
        if (brand === 'unionpay' && i % 3 !== 0) continue;
        const supported = brand !== 'mastercard' || i % 4 !== 3;
        await tx.query(`INSERT INTO atm_card_brands (atm_id, brand_code, supported) VALUES ($1,$2,$3)`, [
          id, brand, supported,
        ]);
      }
    }

    // Replace the history the trigger just wrote with six weeks of made-up history.
    await tx.query(`DELETE FROM atm_status_history WHERE bank_id = $1`, [bankId]);
    for (const [i, id] of ids.entries()) {
      const busy = SITES[i]![6];
      const rows: Array<[string, Date, Date | null]> = [];
      let at = now - DAYS * 24 * HOUR;
      const current = NOW_STATUS[i];
      // Ends a few hours before now when the ATM is down today.
      const lastUp = current ? now - (2 + random() * 6) * HOUR : now;
      while (at < lastUp) {
        // Busy sites run out of cash more often; repairs take from under an hour to two days.
        const up = (40 + random() * 160) * HOUR / busy;
        const upEnd = Math.min(at + up, lastUp);
        rows.push(['operational', new Date(at), upEnd >= now ? null : new Date(upEnd)]);
        if (upEnd >= lastUp) break;
        const cause = random() < 0.45 * busy ? 'out_of_cash' : pick(['out_of_service', 'out_of_service', 'maintenance', 'temporarily_unavailable']);
        const length = (cause === 'out_of_cash' ? 2 + random() * 10 : cause === 'maintenance' ? 1 + random() * 4 : 1 + random() * 30) * HOUR;
        const downEnd = Math.min(upEnd + length, lastUp);
        rows.push([cause, new Date(upEnd), new Date(downEnd)]);
        at = downEnd;
      }
      if (current) {
        const last = rows[rows.length - 1]!;
        if (last[2] === null) last[2] = new Date(lastUp);
        rows.push([current, new Date(lastUp), null]);
      } else if (rows[rows.length - 1]![2] !== null) {
        rows.push(['operational', rows[rows.length - 1]![2]!, null]);
      }
      for (const [status, from, to] of rows) {
        await tx.query(
          `INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at, ended_at)
           VALUES ($1, $2, $3, $4, $4, $5)`,
          [id, bankId, status, from, to],
        );
      }
    }
    return ids;
  });

  // Queue reports: weekdays busier than weekends, lunch and after work busiest.
  const reports: Array<[string, number, Date]> = [];
  for (const [i, id] of atmIds.entries()) {
    const busy = SITES[i]![6];
    for (let day = DAYS; day >= 0; day--) {
      const date = new Date(now - day * 24 * HOUR);
      const weekend = [0, 6].includes(date.getUTCDay());
      for (const hour of Object.keys(HOUR_QUEUE).map(Number)) {
        if (random() < 0.35) continue;
        // Malawi is UTC+2.
        const when = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour - 2, Math.floor(random() * 60));
        if (when > now) continue;
        const average = HOUR_QUEUE[hour]! * busy * (weekend ? 0.6 : 1);
        reports.push([id, Math.max(0, Math.round(average * (0.6 + random() * 0.8))), new Date(when)]);
      }
    }
  }
  for (let start = 0; start < reports.length; start += 1000) {
    const batch = reports.slice(start, start + 1000);
    await pool.query(
      `INSERT INTO queue_observations (id, atm_id, source, count, observed_at, client_event_id)
       SELECT gen_random_uuid(), atm, 'human_report', n, at, gen_random_uuid()
       FROM unnest($1::uuid[], $2::int[], $3::timestamptz[]) AS r(atm, n, at)`,
      [batch.map((r) => r[0]), batch.map((r) => r[1]), batch.map((r) => r[2])],
    );
  }
  for (const id of atmIds) await recomputeWait(pool, id);

  // Reasons for today's outages, as staff would write them.
  await pool.query(
    `UPDATE atm_status_history SET note = CASE status
       WHEN 'out_of_cash' THEN 'Cash delivery due this afternoon'
       WHEN 'out_of_service' THEN 'Card reader jammed, technician called'
       WHEN 'maintenance' THEN 'Replacing the receipt printer'
     END
     WHERE bank_id = $1 AND ended_at IS NULL AND status <> 'operational'`,
    [bankId],
  );

  // One window of planned maintenance tomorrow morning, to show on the dashboard.
  await pool.query(
    `INSERT INTO atm_maintenance (atm_id, bank_id, starts_at, ends_at, note)
     SELECT $1, $2, d + interval '8 hours', d + interval '11 hours', 'New card reader'
     FROM (SELECT (date_trunc('day', now() AT TIME ZONE $3) + interval '1 day') AT TIME ZONE $3 AS d) t`,
    [atmIds[1], bankId, config.reportTimeZone],
  );

  console.log(`Demo bank "${args.name}" (${slug}) is ready: ${atmIds.length} ATMs, ${reports.length} queue reports.`);
  console.log('Sign in to the back office with:');
  for (const person of people) {
    if (person.email) console.log(`  ${person.email.padEnd(36)} ${person.role}`);
  }
  console.log(`  Password: ${password}   (everyone; reporters' PIN: 1234)`);
}

try {
  await main();
} finally {
  await pool.end();
}
