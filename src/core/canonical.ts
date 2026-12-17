/**
 * `value` as JSON with every object's keys in one order: PostgreSQL's `jsonb` keeps keys in an
 * order of its own, so a report read back is the same report with its keys moved.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, nested) => {
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) return nested;
    return Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a < b ? -1 : 1));
  });
}
