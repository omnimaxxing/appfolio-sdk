/**
 * Retry policy:
 *   network error / timeout      → backoff (writes too: they carry an Idempotency-Key)
 *   409 + Retry-After             → Retry-After (idempotent request still processing)
 *   429                           → Retry-After, and the caller pauses the whole credential
 *   500, 502, 503, 504            → exponential backoff with full jitter
 *   533                           → Retry-After (maintenance)
 *   401 (OAuth)                   → once, after a token refresh (handled by the transport)
 *   everything else               → no
 */

export type RetryReason = 'network' | 'timeout' | 'conflict' | 'rate_limited' | 'server_error' | 'maintenance';

export interface RetryDecision {
  retry: boolean;
  reason?: RetryReason;
  /** Milliseconds to wait. */
  delayMs?: number;
  /** The delay came from the server's Retry-After. */
  fromServer?: boolean;
}

export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 8_000;

/** Exponential backoff with full jitter: random in [0, min(cap, base · 2^attempt)]. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  return Math.round(random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt));
}

/** `Retry-After` as seconds or an HTTP date → milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function decideRetry(
  outcome: { status: number; headers: Headers } | { error: 'network' | 'timeout' },
  attempt: number,
): RetryDecision {
  if ('error' in outcome) return { retry: true, reason: outcome.error, delayMs: backoffDelay(attempt) };
  const { status, headers } = outcome;
  const retryAfter = parseRetryAfter(headers.get('retry-after'));
  const fromHeader = (reason: RetryReason, fallback: number): RetryDecision =>
    retryAfter === undefined
      ? { retry: true, reason, delayMs: fallback }
      : { retry: true, reason, delayMs: retryAfter, fromServer: true };
  if (status === 409) return retryAfter === undefined ? { retry: false } : fromHeader('conflict', 1000);
  if (status === 429) return fromHeader('rate_limited', 1000);
  if (status === 533) return fromHeader('maintenance', backoffDelay(attempt));
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return { retry: true, reason: 'server_error', delayMs: backoffDelay(attempt) };
  }
  return { retry: false };
}
