/**
 * Deterministic JSON: object keys sorted, except the members of `properties` maps, which keep
 * spec order so generated interfaces list fields the way AppFolio documents them.
 */
export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sortKeys(value, false), null, 2)}\n`;
}

function sortKeys(value: unknown, keepOrder: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => sortKeys(item, false));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (!keepOrder) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, unknown> = {};
  for (const [key, child] of entries) out[key] = sortKeys(child, key === 'properties');
  return out;
}
