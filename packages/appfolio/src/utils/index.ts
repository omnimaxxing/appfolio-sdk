/** Small helpers for AppFolio's data formats. Also exported from the package root. */
import { redact } from '../core/body.ts';
import { EPOCH, formatDate, formatDateTime } from '../core/query.ts';

export { EPOCH, formatDate, formatDateTime, redact };

function normalizeAmount(input: string | number): { negative: boolean; whole: string; fraction: string } {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new TypeError(`Not an amount: ${input}`);
    input = input.toFixed(2);
  }
  let text = input.trim().replace(/[$,\s]/g, '');
  // AppFolio sends "" for an absent amount (e.g. the Debit of a credit-only GL row): treat it as zero.
  if (text === '') return { negative: false, whole: '0', fraction: '' };
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  }
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[1] === '' && (match[2] ?? '') === '')) throw new TypeError(`Not an amount: "${String(input)}"`);
  return { negative, whole: match[1] || '0', fraction: match[2] ?? '' };
}

/**
 * `"1,234.56"` → `1234.56`. Accepts thousands separators, `$`, and `(1.00)` or `-1.00` negatives. `""` is 0.
 * Floating point: prefer `parseAmountCents` for arithmetic.
 */
export function parseAmount(input: string | number): number {
  const { negative, whole, fraction } = normalizeAmount(input);
  const value = Number(`${whole}.${fraction || '0'}`);
  return negative ? -value : value;
}

/** `"1,234.56"` → `123456` (integer cents, exact). `""` is 0. A third decimal rounds half away from zero. */
export function parseAmountCents(input: string | number): number {
  const { negative, whole, fraction } = normalizeAmount(input);
  const padded = `${fraction}000`;
  let cents = Number(whole) * 100 + Number(padded.slice(0, 2));
  if (Number(padded[2]) >= 5) cents += 1;
  return negative && cents !== 0 ? -cents : cents;
}

/** `"08/27/2026"` (gl_details) or an ISO date/date-time → `"2026-08-27"`. */
export function parseAppFolioDate(input: string): string {
  const text = input.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (us) return `${us[3]}-${(us[1] as string).padStart(2, '0')}-${(us[2] as string).padStart(2, '0')}`;
  const iso = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(text);
  if (iso) return iso[1] as string;
  throw new TypeError(`Not an AppFolio date: "${input}"`);
}

/**
 * The incremental-sync idiom as a helper:
 *
 * ```ts
 * const cursor = syncCursor(await db.getCursor('vendors'));       // undefined the first time → epoch
 * for await (const v of appfolio.vendors.list({ filters: { LastUpdatedAtFrom: cursor.since } })) …
 * await db.setCursor('vendors', cursor.next);                      // save only after success
 * ```
 *
 * `next` is the time the sync *started*, minus `overlapSeconds` (default 60), so records updated while the sync ran
 * are picked up next time. `LastUpdatedAtFrom` is exclusive to the second and compared with AppFolio's clock, so the
 * overlap must cover how far your clock may run *ahead* of AppFolio's. Upserts make re-seen records harmless.
 */
export function syncCursor(
  previous?: string | Date | null,
  now: Date = new Date(),
  { overlapSeconds = 60 }: { overlapSeconds?: number } = {},
): { since: string; next: string } {
  const since = previous instanceof Date ? formatDateTime(previous) : previous || EPOCH;
  return { since, next: formatDateTime(new Date(now.getTime() - overlapSeconds * 1000)) };
}
