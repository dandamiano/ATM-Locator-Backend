/**
 * @module audit/diff
 * @layer domain
 * @description Before/after values of the fields a write touched, for audit metadata.
 */

export type Changes = Record<string, { from: unknown; to: unknown }>;

/** Objects are compared without regard to key order. */
function normalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value ?? null;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: string[],
): Changes {
  const changes: Changes = {};
  for (const field of fields) {
    const from = normalize(before[field]);
    const to = normalize(after[field]);
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[field] = { from, to };
  }
  return changes;
}
