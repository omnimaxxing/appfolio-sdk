/**
 * Filter encoding (`filters[Name]=value`), required-filter checks and ID chunking.
 * Filter names are AppFolio's PascalCase names, untouched.
 */
import { AppFolioConfigError, MissingFilterError } from './errors.ts';
import type { OperationMeta } from './operation.ts';

export const EPOCH = '1970-01-01T00:00:00Z';
export const DEFAULT_MAX_IDS_PER_REQUEST = 300;

/** `YYYY-MM-DDTHH:mm:ssZ` in UTC, no milliseconds: AppFolio's documented format. */
export function formatDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new AppFolioConfigError('Invalid Date');
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** `YYYY-MM-DD`, taken in UTC. Pass a string instead to avoid time-zone surprises. */
export function formatDate(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new AppFolioConfigError('Invalid Date');
  return date.toISOString().slice(0, 10);
}

type FilterValue = string | number | boolean | Date | readonly (string | number | Date)[] | null | undefined;
export type Filters = Record<string, FilterValue>;

function scalar(name: string, value: unknown, format: 'date' | 'date-time' | undefined): string {
  if (value instanceof Date) return format === 'date' ? formatDate(value) : formatDateTime(value);
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  throw new AppFolioConfigError(`filters.${name} has an unsupported value type (${typeof value}).`);
}

/** Normalized filter values: every multi-value filter becomes a string array. */
export function normalizeFilters(filters: Filters | undefined, meta: OperationMeta): Map<string, string | string[]> {
  const out = new Map<string, string | string[]>();
  for (const [name, value] of Object.entries(filters ?? {})) {
    if (value === undefined) continue;
    if (value === null) throw new AppFolioConfigError(`filters.${name} is null. Omit it instead.`);
    const format = meta.dateFilters?.[name];
    const isMulti = meta.multiFilters?.includes(name) ?? false;
    if (Array.isArray(value)) {
      if (!isMulti)
        throw new AppFolioConfigError(`filters.${name} takes a single value on ${meta.resource}.${meta.name}().`);
      // An empty list would be sent as `filters[X]=`, which AppFolio may treat as "no filter" (everything).
      if (value.length === 0)
        throw new AppFolioConfigError(`filters.${name} is an empty list. Omit it, or skip the call.`);
      out.set(
        name,
        value.map((v) => scalar(name, v, format)),
      );
    } else if (isMulti && typeof value === 'string' && value.includes(',')) {
      const values = value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (values.length === 0)
        throw new AppFolioConfigError(`filters.${name} has no values ("${value}"). Omit it, or skip the call.`);
      out.set(name, values);
    } else {
      out.set(name, scalar(name, value, format));
    }
  }
  return out;
}

const present = (value: string | string[] | undefined) =>
  value !== undefined && (Array.isArray(value) ? value.length > 0 : value !== '');

/** Throws MissingFilterError unless one required group is fully present. */
export function checkRequiredFilters(filters: Map<string, string | string[]>, meta: OperationMeta): void {
  const groups = meta.requiredFilters;
  if (!groups?.length) return;
  if (groups.some((group) => group.every((name) => present(filters.get(name))))) return;
  throw new MissingFilterError(
    `appfolio.${meta.resource}.${meta.name}()`,
    groups.map((g) => [...g]),
  );
}

/**
 * Splits an oversized multi-value filter (more than `maxIds` values) into several filter sets.
 * AppFolio rejects URLs past ~350 UUIDs with 414. Results are the union of the chunks, in order.
 */
export function chunkFilters(
  filters: Map<string, string | string[]>,
  maxIds: number,
): Map<string, string | string[]>[] {
  const oversized = [...filters].filter(([, v]) => Array.isArray(v) && v.length > maxIds);
  if (oversized.length === 0) return [filters];
  if (oversized.length > 1) {
    throw new AppFolioConfigError(
      `Only one filter can have more than ${maxIds} values per call (got ${oversized.map(([k]) => k).join(', ')}). Split the call yourself.`,
    );
  }
  const [name, values] = oversized[0] as [string, string[]];
  const chunks: Map<string, string | string[]>[] = [];
  for (let i = 0; i < values.length; i += maxIds) {
    const chunk = new Map(filters);
    chunk.set(name, values.slice(i, i + maxIds));
    chunks.push(chunk);
  }
  return chunks;
}

/** Percent-encodes a filter value, keeping `,` and `:` readable (both are legal in a query). */
function encodeValue(value: string): string {
  return encodeURIComponent(value).replace(/%2C/gi, ',').replace(/%3A/gi, ':');
}

/** `filters[Name]=a,b&page[size]=100`, brackets unencoded as AppFolio documents them. */
export function buildQuery(filters: Map<string, string | string[]>, pageSize: number | undefined): string {
  const parts: string[] = [];
  for (const [name, value] of filters) {
    parts.push(`filters[${encodeURIComponent(name)}]=${encodeValue(Array.isArray(value) ? value.join(',') : value)}`);
  }
  if (pageSize !== undefined) parts.push(`page[size]=${pageSize}`);
  return parts.join('&');
}

/** Validates `page.size` against the operation's rules. */
export function resolvePageSize(
  page: { size?: number | undefined } | undefined,
  meta: OperationMeta,
): number | undefined {
  if (page?.size === undefined) return undefined;
  if (!meta.pagination?.sizeSettable) {
    throw new AppFolioConfigError(
      `appfolio.${meta.resource}.${meta.name}() doesn't accept page.size. Leave page unset.`,
    );
  }
  if (!Number.isInteger(page.size) || page.size < 1)
    throw new AppFolioConfigError('page.size must be a positive integer.');
  return page.size;
}

/** Fills `{BillId}` style placeholders, URL-encoding each value. */
export function fillPath(meta: OperationMeta, args: readonly string[]): string {
  const names = meta.pathParams ?? [];
  if (args.length !== names.length) {
    throw new AppFolioConfigError(`appfolio.${meta.resource}.${meta.name}() needs ${names.length} ID argument(s).`);
  }
  let path = meta.path;
  names.forEach((name, i) => {
    const value = args[i];
    if (typeof value !== 'string' || value === '') {
      throw new AppFolioConfigError(`appfolio.${meta.resource}.${meta.name}(): ${name} must be a non-empty string.`);
    }
    path = path.replace(`{${name}}`, encodeURIComponent(value));
  });
  return path;
}
