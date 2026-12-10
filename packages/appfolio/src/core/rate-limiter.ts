/**
 * Client-side rate limiter modelled on AppFolio's own rules:
 *   - fixed windows aligned to the clock (each second, minute and hour boundary), per credential;
 *   - gl_details and jobs: at most 5 requests in any 15 seconds (sliding log: AppFolio doesn't say
 *     whether that window is clock-aligned, so we take the stricter reading);
 *   - a global concurrency cap, plus per-operation caps (gl_details runs one at a time);
 *   - a global pause after a 429: the whole credential is throttled, not one request.
 * Waiting longer than `maxWaitMs` fails fast with RateLimitError instead of hanging.
 */
import { APIUserAbortError, RateLimitError, type RateLimitWindow } from './errors.ts';
import { type RateLimitWaitInfo, serverTag } from './runtime.ts';

export interface RateLimitOptions {
  /** Default 7 (AppFolio allows 8). */
  perSecond?: number;
  /** Default 250 (AppFolio allows 256). */
  perMinute?: number;
  /** Default 4,000 (AppFolio allows 4,096). The real constraint for big syncs: ~1.1 requests/second. */
  perHour?: number;
  /** Max requests in flight across the credential. Default 4. */
  maxConcurrency?: number;
}

export interface AcquireRequest {
  operation: string;
  method: string;
  path: string;
  rateClass?: 'gl_details' | 'jobs' | undefined;
  /** Per-operation in-flight cap. */
  concurrency?: number | undefined;
  /** Fail with RateLimitError when the wait would be longer than this. */
  maxWaitMs: number;
  signal?: AbortSignal | undefined;
  onWait?: ((info: RateLimitWaitInfo) => void) | undefined;
}

export interface WindowStatus {
  used: number;
  limit: number;
}

export interface RateLimitStatus {
  second: WindowStatus;
  minute: WindowStatus;
  hour: WindowStatus;
  gl_details: WindowStatus;
  jobs: WindowStatus;
  pausedUntil: Date | null;
  inFlight: number;
  queued: number;
}

export const CLASS_LIMIT = 5;
/** Wait this long past a window reset before sending: our clock and AppFolio's are not identical. */
export const WINDOW_MARGIN_MS = 50;
export const CLASS_WINDOW_MS = 15_000;

interface FixedWindow {
  name: 'second' | 'minute' | 'hour';
  size: number;
  limit: number;
  bucket: number;
  count: number;
}

interface Waiter {
  req: AcquireRequest;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  notified: boolean;
  cleanup: () => void;
}

export class RateLimiter {
  private readonly windows: FixedWindow[];
  private readonly maxConcurrency: number;
  private readonly classLog = new Map<string, number[]>();
  private readonly inFlightBy = new Map<string, number>();
  private inFlight = 0;
  private pausedUntil = 0;
  private queue: Waiter[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Number.POSITIVE_INFINITY;

  constructor(options: RateLimitOptions = {}) {
    this.windows = [
      { name: 'second', size: 1_000, limit: options.perSecond ?? 7, bucket: -1, count: 0 },
      { name: 'minute', size: 60_000, limit: options.perMinute ?? 250, bucket: -1, count: 0 },
      { name: 'hour', size: 3_600_000, limit: options.perHour ?? 4_000, bucket: -1, count: 0 },
    ];
    this.maxConcurrency = options.maxConcurrency ?? 4;
  }

  /** Waits for a slot. Resolves to a `release()` to call when the response has been read. */
  acquire(req: AcquireRequest): Promise<() => void> {
    if (req.signal?.aborted) return Promise.reject(new APIUserAbortError());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { req, resolve, reject, notified: false, cleanup: () => {} };
      if (req.signal) {
        const onAbort = () => {
          this.queue = this.queue.filter((w) => w !== waiter);
          reject(new APIUserAbortError());
          this.pump();
        };
        req.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => req.signal?.removeEventListener('abort', onAbort);
      }
      this.queue.push(waiter);
      this.pump();
    });
  }

  /** Pause every request until `ms` from now (after a 429). */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
    this.pump();
  }

  status(): RateLimitStatus {
    const now = Date.now();
    const fixed = (w: FixedWindow): WindowStatus => ({
      used: w.bucket === Math.floor(now / w.size) ? w.count : 0,
      limit: w.limit,
    });
    const cls = (name: string): WindowStatus => ({
      used: (this.classLog.get(name) ?? []).filter((t) => t > now - CLASS_WINDOW_MS).length,
      limit: CLASS_LIMIT,
    });
    const [second, minute, hour] = this.windows as [FixedWindow, FixedWindow, FixedWindow];
    return {
      second: fixed(second),
      minute: fixed(minute),
      hour: fixed(hour),
      gl_details: cls('gl_details'),
      jobs: cls('jobs'),
      pausedUntil: this.pausedUntil > now ? new Date(this.pausedUntil) : null,
      inFlight: this.inFlight,
      queued: this.queue.length,
    };
  }

  /** When `req` may run, and what it waits on. */
  private readyAt(req: AcquireRequest, now: number): { at: number; window: RateLimitWindow | 'pause' } {
    let at = now;
    let window: RateLimitWindow | 'pause' = 'unknown';
    if (this.pausedUntil > at) {
      at = this.pausedUntil;
      window = 'pause';
    }
    for (const w of this.windows) {
      const bucket = Math.floor(now / w.size);
      if (w.bucket === bucket && w.count >= w.limit && (bucket + 1) * w.size + WINDOW_MARGIN_MS > at) {
        at = (bucket + 1) * w.size + WINDOW_MARGIN_MS;
        window = w.name;
      }
    }
    if (req.rateClass) {
      const log = (this.classLog.get(req.rateClass) ?? []).filter((t) => t > now - CLASS_WINDOW_MS);
      if (log.length >= CLASS_LIMIT) {
        const free = (log[log.length - CLASS_LIMIT] as number) + CLASS_WINDOW_MS;
        if (free > at) {
          at = free;
          window = req.rateClass;
        }
      }
    }
    return { at, window };
  }

  private concurrencyBlocked(req: AcquireRequest): boolean {
    if (this.inFlight >= this.maxConcurrency) return true;
    return req.concurrency !== undefined && (this.inFlightBy.get(req.operation) ?? 0) >= req.concurrency;
  }

  private grant(waiter: Waiter, now: number): void {
    const { req } = waiter;
    for (const w of this.windows) {
      const bucket = Math.floor(now / w.size);
      if (w.bucket !== bucket) {
        w.bucket = bucket;
        w.count = 0;
      }
      w.count++;
    }
    if (req.rateClass) {
      const log = (this.classLog.get(req.rateClass) ?? []).filter((t) => t > now - CLASS_WINDOW_MS);
      log.push(now);
      this.classLog.set(req.rateClass, log);
    }
    this.inFlight++;
    this.inFlightBy.set(req.operation, (this.inFlightBy.get(req.operation) ?? 0) + 1);
    waiter.cleanup();
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      this.inFlight--;
      this.inFlightBy.set(req.operation, (this.inFlightBy.get(req.operation) ?? 1) - 1);
      this.pump();
    });
  }

  private pump(): void {
    const now = Date.now();
    let nextAt = Number.POSITIVE_INFINITY;
    const remaining: Waiter[] = [];
    for (const waiter of this.queue) {
      const { req } = waiter;
      const { at, window } = this.readyAt(req, now);
      if (at > now) {
        const waitMs = at - now;
        if (waitMs > req.maxWaitMs) {
          waiter.cleanup();
          waiter.reject(clientSideRateLimitError(req, waitMs, window));
          continue;
        }
        if (!waiter.notified) {
          waiter.notified = true;
          req.onWait?.({
            operation: req.operation,
            waitMs,
            reason: window === 'pause' ? 'pause' : 'window',
            window: window === 'pause' ? undefined : window,
          });
        }
        nextAt = Math.min(nextAt, at);
        remaining.push(waiter);
        continue;
      }
      if (this.concurrencyBlocked(req)) {
        if (!waiter.notified) {
          waiter.notified = true;
          req.onWait?.({ operation: req.operation, waitMs: 0, reason: 'concurrency', window: undefined });
        }
        remaining.push(waiter);
        continue;
      }
      this.grant(waiter, now);
    }
    this.queue = remaining;
    if (nextAt < this.timerAt || (this.timer && nextAt === Number.POSITIVE_INFINITY)) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.timerAt = Number.POSITIVE_INFINITY;
      if (nextAt !== Number.POSITIVE_INFINITY) {
        this.timerAt = nextAt;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.timerAt = Number.POSITIVE_INFINITY;
          this.pump();
        }, nextAt - now);
      }
    }
  }
}

function clientSideRateLimitError(
  req: AcquireRequest,
  waitMs: number,
  window: RateLimitWindow | 'pause',
): RateLimitError {
  const retryAfter = Math.ceil(waitMs / 1000);
  const what = window === 'pause' ? 'AppFolio asked us to pause' : `the ${window} rate window is full`;
  return new RateLimitError({
    status: 429,
    method: req.method,
    path: req.path,
    headers: new Headers(),
    body: undefined,
    attempts: 0,
    operation: req.operation,
    retryAfter,
    window: window === 'pause' ? windowFromRetryAfter(retryAfter) : window,
    hint: `Not sent: ${what} for another ${retryAfter}s, longer than maxRetryAfter. Retry after that, or raise maxRetryAfter (Infinity for long-running syncs).`,
  });
}

/** Best guess at which AppFolio window a server Retry-After refers to. */
export function windowFromRetryAfter(seconds: number | undefined): RateLimitWindow {
  if (seconds === undefined) return 'unknown';
  if (seconds <= 1) return 'second';
  if (seconds <= 60) return 'minute';
  return 'hour';
}

// AppFolio's limits are per credential, whatever fetch function sends the requests: keyed by credential and server
// (see SERVER_TAG), never by the fetch function itself.
let registry = new Map<string, RateLimiter>();

/** One limiter per credential (and API host) and server in the process. The first client's `rateLimit` options win. */
export function sharedRateLimiter(
  key: string,
  options: RateLimitOptions | undefined,
  fetchImpl: typeof fetch,
): RateLimiter {
  const fullKey = `${key}|${serverTag(fetchImpl)}`;
  let limiter = registry.get(fullKey);
  if (!limiter) {
    limiter = new RateLimiter(options);
    registry.set(fullKey, limiter);
  }
  return limiter;
}

/** @internal for tests */
export function resetRateLimiters(): void {
  registry = new Map();
}
