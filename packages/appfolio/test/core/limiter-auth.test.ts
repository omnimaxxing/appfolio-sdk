import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resetAuthState, TokenManager, warnBasicAuth } from '../../src/core/auth.ts';
import { APIUserAbortError, AuthenticationError, RateLimitError } from '../../src/core/errors.ts';
import { type AcquireRequest, RateLimiter } from '../../src/core/rate-limiter.ts';
import { json } from '../helpers.ts';

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const req = (overrides: Partial<AcquireRequest> = {}): AcquireRequest => ({
  operation: 'op',
  method: 'GET',
  path: '/x',
  maxWaitMs: Number.POSITIVE_INFINITY,
  ...overrides,
});

/** Acquire and immediately release; resolves to the (fake) time the slot was granted. */
async function hit(limiter: RateLimiter, r: AcquireRequest = req()): Promise<number> {
  const release = await limiter.acquire(r);
  release();
  return Date.now();
}

describe('RateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  test('fixed per-second window aligned to the clock: the 8th request waits for the next second', async () => {
    vi.setSystemTime(T0 + 400);
    const limiter = new RateLimiter({ perSecond: 7 });
    const times = Array.from({ length: 8 }, () => hit(limiter));
    await vi.advanceTimersByTimeAsync(1000);
    const granted = await Promise.all(times);
    expect(granted.slice(0, 7).every((t) => t === T0 + 400)).toBe(true);
    expect(granted[7]).toBe(T0 + 1050); // the top of the next second (+50ms margin), not 1s after the first
  });

  test('a request just after a boundary is a fresh window (fixed, not rolling)', async () => {
    vi.setSystemTime(T0 + 999);
    const limiter = new RateLimiter({ perSecond: 2 });
    await hit(limiter);
    await hit(limiter);
    const third = hit(limiter);
    await vi.advanceTimersByTimeAsync(51);
    expect(await third).toBe(T0 + 1050);
    expect(limiter.status().second).toEqual({ used: 1, limit: 2 });
  });

  test('minute and hour windows count too', async () => {
    const limiter = new RateLimiter({ perSecond: 100, perMinute: 3, perHour: 1000 });
    await hit(limiter);
    await hit(limiter);
    await hit(limiter);
    const fourth = hit(limiter);
    await vi.advanceTimersByTimeAsync(60_050);
    expect(await fourth).toBe(T0 + 60_050);
  });

  test('gl_details and jobs: at most 5 per sliding 15 seconds, independent of each other', async () => {
    const limiter = new RateLimiter({ perSecond: 100 });
    const gl = req({ operation: 'gl', rateClass: 'gl_details' });
    for (let i = 0; i < 5; i++) {
      await hit(limiter, gl);
      vi.advanceTimersByTime(1000);
    }
    expect(await hit(limiter, req({ operation: 'jobs', rateClass: 'jobs' }))).toBe(T0 + 5000);
    const sixth = hit(limiter, gl);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await sixth).toBe(T0 + 15_000); // first gl request + 15s
    expect(limiter.status().gl_details.limit).toBe(5);
  });

  test('concurrency: global cap and per-operation cap (gl_details runs one at a time)', async () => {
    const limiter = new RateLimiter({ perSecond: 100, maxConcurrency: 2 });
    const r1 = await limiter.acquire(req({ operation: 'gl', concurrency: 1 }));
    let second = false;
    void limiter.acquire(req({ operation: 'gl', concurrency: 1 })).then(() => {
      second = true;
    });
    const other = await limiter.acquire(req({ operation: 'other' }));
    let third = false;
    void limiter.acquire(req({ operation: 'other' })).then(() => {
      third = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect([second, third]).toEqual([false, false]);
    expect(limiter.status().inFlight).toBe(2);
    r1();
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toBe(true); // first in line, and the gl slot is free
    other();
    await vi.advanceTimersByTimeAsync(0);
    expect(third).toBe(true);
  });

  test('a waiter blocked by its own class does not block other operations', async () => {
    const limiter = new RateLimiter({ perSecond: 100 });
    for (let i = 0; i < 5; i++) await hit(limiter, req({ rateClass: 'jobs' }));
    const blocked = hit(limiter, req({ rateClass: 'jobs' }));
    expect(await hit(limiter)).toBe(T0);
    await vi.advanceTimersByTimeAsync(15_000);
    await blocked;
  });

  test('pause() holds every request (global 429 pause)', async () => {
    const limiter = new RateLimiter();
    const waits: string[] = [];
    limiter.pause(11_000);
    const a = hit(limiter, req({ onWait: (w) => waits.push(w.reason) }));
    const b = hit(limiter, req({ operation: 'other' }));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await a).toBe(T0 + 11_000);
    expect(await b).toBe(T0 + 11_000);
    expect(waits).toEqual(['pause']);
    expect(limiter.status().pausedUntil).toBeNull();
  });

  test('fails fast when the wait exceeds maxWaitMs, naming the window', async () => {
    const limiter = new RateLimiter({ perSecond: 100, perHour: 1 });
    await hit(limiter);
    const error = await limiter.acquire(req({ maxWaitMs: 60_000 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).window).toBe('hour');
    expect((error as RateLimitError).retryAfter).toBe(3601); // reset + 50ms margin, rounded up
    expect((error as RateLimitError).message).toContain('maxRetryAfter');
  });

  test('abort while queued rejects with APIUserAbortError and frees the queue', async () => {
    const limiter = new RateLimiter({ perSecond: 1 });
    await hit(limiter);
    const controller = new AbortController();
    const waiting = limiter.acquire(req({ signal: controller.signal }));
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(APIUserAbortError);
    expect(limiter.status().queued).toBe(0);
    await expect(limiter.acquire(req({ signal: controller.signal }))).rejects.toBeInstanceOf(APIUserAbortError);
  });

  test('status() reports used counts and limits', async () => {
    const limiter = new RateLimiter();
    await hit(limiter);
    expect(limiter.status()).toMatchObject({
      second: { used: 1, limit: 7 },
      minute: { used: 1, limit: 250 },
      hour: { used: 1, limit: 4000 },
      pausedUntil: null,
      inFlight: 0,
      queued: 0,
    });
  });
});

describe('TokenManager', () => {
  beforeEach(() => resetAuthState());

  test('refresh window: min(60s, 20% of expires_in), always from expires_in', () => {
    const now = 1_000_000;
    const token = (expiresIn: number, left: number) => ({ accessToken: 't', expiresIn, expiresAt: now + left * 1000 });
    expect(TokenManager.needsRefresh(token(300, 61), now)).toBe(false);
    expect(TokenManager.needsRefresh(token(300, 60), now)).toBe(true);
    expect(TokenManager.needsRefresh(token(100, 21), now)).toBe(false); // 20% of 100s = 20s
    expect(TokenManager.needsRefresh(token(100, 20), now)).toBe(true);
    expect(TokenManager.needsRefresh(undefined, now)).toBe(true);
  });

  test('single flight: concurrent callers share one token request; the form body is correct', async () => {
    const bodies: string[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      await new Promise((r) => setTimeout(r, 5));
      return json({ access_token: 'abc', expires_in: 300 });
    });
    const manager = new TokenManager({
      clientId: 'id',
      clientSecret: 's3',
      tokenURL: 'https://api.appfolio.com/oauth/token',
      fetch: fetch as typeof globalThis.fetch,
    });
    const tokens = await Promise.all([manager.getToken(), manager.getToken(), manager.getToken()]);
    expect(tokens).toEqual(['abc', 'abc', 'abc']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bodies[0]).toBe('grant_type=client_credentials&client_id=id&client_secret=s3');
    await manager.getToken();
    expect(fetch).toHaveBeenCalledTimes(1);
    manager.invalidate('abc');
    await manager.getToken();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('a 4xx from the token endpoint is an AuthenticationError with a hint, not a retry', async () => {
    const manager = new TokenManager({
      clientId: 'id',
      clientSecret: 'bad',
      tokenURL: 'https://api.appfolio.com/oauth/token',
      fetch: (async () => json({ error: 'invalid_client' }, 401)) as typeof globalThis.fetch,
    });
    const error = await manager.getToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as AuthenticationError).message).toContain('invalid_client');
    expect((error as AuthenticationError).message).not.toContain('bad');
  });

  test('a token store is consulted before fetching', async () => {
    const stored = { accessToken: 'from-store', expiresIn: 300, expiresAt: Date.now() + 200_000 };
    const fetch = vi.fn();
    const manager = new TokenManager({
      clientId: 'id',
      clientSecret: 's',
      tokenURL: 'https://api.appfolio.com/oauth/token',
      fetch: fetch as unknown as typeof globalThis.fetch,
      store: { get: () => stored, set: () => {} },
    });
    expect(await manager.getToken()).toBe('from-store');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Basic Auth warning', () => {
  beforeEach(() => resetAuthState());
  test('warns once with days left, then errors after the sunset', () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    warnBasicAuth(logger, Date.parse('2027-02-27T00:00:00Z'));
    warnBasicAuth(logger, Date.parse('2027-02-27T00:00:00Z'));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('(2 days left)');
    resetAuthState();
    warnBasicAuth(logger, Date.parse('2027-03-02T00:00:00Z'));
    expect(logger.error.mock.calls[0]?.[0]).toContain('stopped working on 2027-03-01');
  });
});
