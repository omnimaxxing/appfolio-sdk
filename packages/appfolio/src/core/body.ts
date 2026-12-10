/**
 * Request bodies, idempotency keys, sensitive-field stripping and PATCH serialization.
 */
import { AppFolioConfigError } from './errors.ts';
import type { OperationMeta } from './operation.ts';
import { formatDate, formatDateTime } from './query.ts';

// ---------------------------------------------------------------- idempotency

/** A fresh key for one logical call, reused across all its retries. */
export function newIdempotencyKey(): string {
  return `afsdk_${crypto.randomUUID()}`;
}

/** AppFolio: at most 256 printable ASCII characters (0x20–0x7E). */
export function validateIdempotencyKey(key: string): string {
  if (key.length === 0 || key.length > 256 || !/^[\x20-\x7E]+$/.test(key)) {
    throw new AppFolioConfigError('idempotencyKey must be 1–256 printable ASCII characters.');
  }
  return key;
}

// ---------------------------------------------------------------- JSON bodies

/** Converts Dates: fields listed in `bodyDateFields` become `YYYY-MM-DD`, others date-times. */
export function serializeBody(value: unknown, meta: OperationMeta, path = ''): unknown {
  if (value instanceof Date) {
    return meta.bodyDateFields?.includes(path) ? formatDate(value) : formatDateTime(value);
  }
  if (Array.isArray(value)) return value.map((item) => serializeBody(item, meta, `${path}[]`));
  if (value && typeof value === 'object' && !(value instanceof Blob)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) out[key] = serializeBody(child, meta, path ? `${path}.${key}` : key);
    }
    return out;
  }
  return value;
}

/** multipart/form-data: Blobs become file parts (the spec names the part `File`), the rest strings. */
export function toFormData(body: Record<string, unknown>, meta: OperationMeta): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;
    if (value instanceof Blob) {
      const name = (value as Blob & { name?: unknown }).name;
      form.append(key, value, typeof name === 'string' && name ? name : 'upload');
    } else {
      const serialized = serializeBody(value, meta, key);
      form.append(key, typeof serialized === 'string' ? serialized : JSON.stringify(serialized));
    }
  }
  return form;
}

// ---------------------------------------------------------------- sensitive fields

/** Deletes each dotted path (`Applicants[].SocialSecurityNumber`) from a record, in place. */
export function stripPaths(record: unknown, paths: readonly string[]): void {
  for (const path of paths) stripPath(record, path.split('.'));
}

function stripPath(node: unknown, parts: string[]): void {
  if (!node || typeof node !== 'object' || parts.length === 0) return;
  const [head, ...rest] = parts as [string, ...string[]];
  const isArray = head.endsWith('[]');
  const key = isArray ? head.slice(0, -2) : head;
  const obj = node as Record<string, unknown>;
  if (rest.length === 0 && !isArray) {
    delete obj[key];
    return;
  }
  const child = obj[key];
  if (isArray && Array.isArray(child)) for (const item of child) stripPath(item, rest);
  else stripPath(child, rest);
}

/** Field names that are always treated as sensitive by `redact()` and the logger. */
export const SENSITIVE_NAMES = new Set([
  'SocialSecurityNumber',
  'BirthDate',
  'Birthdate',
  'DateOfBirth',
  'BankAccountNumber',
  'BankAccountRoutingNumber',
  'RoutingNumber',
  'TaxpayerId',
  'TaxPayerId',
  'DriversLicenseNumber',
]);

/** A deep copy with every sensitive field masked. Safe to log. */
export function redact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => redact(item)) as T;
  if (!value || typeof value !== 'object' || value instanceof Date || value instanceof Blob) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = SENSITIVE_NAMES.has(key) && child !== null && child !== undefined ? '[redacted]' : redact(child);
  }
  return out as T;
}

// ---------------------------------------------------------------- PATCH serialization

/**
 * AppFolio rejects concurrent PATCHes to the same record. Calls with the same key run one at a
 * time within this process (other processes can still collide; that surfaces as a retried 409).
 */
export class SerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(
      () => task(),
      () => task(),
    );
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }

  get size(): number {
    return this.tails.size;
  }
}
