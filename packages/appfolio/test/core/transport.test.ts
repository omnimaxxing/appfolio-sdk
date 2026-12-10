import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIUserAbortError,
  AppFolioConfigError,
  AuthenticationError,
  type DataUnavailableError,
  MissingFilterError,
  type NotFoundError,
  PaginationLoopError,
  RateLimitError,
  ResponseValidationError,
  UnprocessableEntityError,
} from '../../src/core/errors.ts';
import type { OperationMeta } from '../../src/core/operation.ts';
import { AppFolio } from '../../src/generated/client.ts';
import {
  createBill,
  fakeFetch,
  json,
  listBills,
  listGlDetails,
  listTenants,
  resetAll,
  retrieveOwner,
  statusResponse,
  testClient,
  text,
  updateBill,
} from '../helpers.ts';

beforeEach(() => resetAll());
afterEach(() => vi.useRealTimers());

const page = (data: unknown[], next: string | null = null) => json({ data, next_page_path: next });
const fast = { maxRetries: 3 }; // retries use real backoff; tests stub Math.random to 0 for instant retries

describe('requests and headers', () => {
  test('OAuth: bearer token, developer and database headers, user agent, no-store', async () => {
    let init: RequestInit | undefined;
    const api = fakeFetch(() => page([]));
    const client = testClient(async (url, i) => {
      init = i;
      return api.fetch(url, i);
    });
    await client._transport.list(listBills, { filters: { LastUpdatedAtFrom: AppFolio.EPOCH } });
    const call = api.calls[0];
    expect(call?.url).toBe('https://api.appfolio.com/api/v0/bills?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z');
    expect(call?.headers.get('authorization')).toBe('Bearer tok-1');
    expect(call?.headers.get('x-appfolio-developer-id')).toBe('dev-1');
    expect(call?.headers.get('x-appfolio-database-id')).toBe('db-1');
    expect(call?.headers.get('user-agent')).toMatch(/^appfolio-sdk\/\d+\.\d+\.\d+ \(/);
    expect(call?.headers.has('idempotency-key')).toBe(false);
    expect(init?.cache).toBe('no-store');
  });

  test('Basic: base64 credentials, no database header, no token request', async () => {
    const api = fakeFetch(() => page([]));
    const client = testClient(api.fetch, { auth: 'basic', clientId: 'me', clientSecret: 'pw', databaseId: undefined });
    await client._transport.list(listBills, { filters: { Id: 'x' } });
    expect(api.calls[0]?.headers.get('authorization')).toBe(`Basic ${btoa('me:pw')}`);
    expect(api.calls[0]?.headers.has('x-appfolio-database-id')).toBe(false);
    expect(api.tokenRequests).toBe(0);
  });

  test('fetchOptions pass through; Next.js `next` options drop the default cache', async () => {
    let init: (RequestInit & { next?: unknown }) | undefined;
    const api = fakeFetch(() => page([]));
    const client = testClient(
      async (url, i) => {
        if (!String(url).endsWith('/oauth/token')) init = i as typeof init;
        return api.fetch(url, i);
      },
      { fetchOptions: { next: { revalidate: 60 } } },
    );
    await client._transport.list(listBills, { filters: { Id: 'x' } });
    expect(init?.next).toEqual({ revalidate: 60 });
    expect(init?.cache).toBeUndefined();
  });

  test('missing required filters reject before any network call', async () => {
    const api = fakeFetch(() => page([]));
    const client = testClient(api.fetch);
    await expect(client._transport.list(listBills, { filters: {} })).rejects.toBeInstanceOf(MissingFilterError);
    await expect(client._transport.list(listGlDetails, { filters: { DateFrom: 'a', DateTo: 'b' } })).rejects.toThrow(
      /PropertyId/,
    );
    expect(api.calls).toHaveLength(0);
  });

  test('JSON bodies with Dates serialized per field; single-record GET unwraps { data }', async () => {
    const api = fakeFetch((call) =>
      call.method === 'POST' ? json({ Id: 'b1' }, 201) : json({ data: { Id: 'o1', Name: 'Owner' } }),
    );
    const client = testClient(api.fetch);
    const created = await client._transport.request(createBill, {
      body: { VendorId: 'v', InvoiceDate: new Date('2026-05-01T00:00:00Z'), LineItems: [{ Amount: '1.00' }] },
    });
    expect(created).toEqual({ Id: 'b1' });
    expect(JSON.parse(api.calls[0]?.body as string)).toEqual({
      VendorId: 'v',
      InvoiceDate: '2026-05-01',
      LineItems: [{ Amount: '1.00' }],
    });
    expect(api.calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(await client._transport.request(retrieveOwner, { pathArgs: ['o1'] })).toEqual({ Id: 'o1', Name: 'Owner' });
    expect(api.calls[1]?.url).toBe('https://api.appfolio.com/api/v0/owners/o1');
  });

  test('withResponse exposes replay, request ID and attempts; asResponse gives a readable Response', async () => {
    const api = fakeFetch(() => json({ Id: 'b1' }, 201, { 'idempotent-replayed': 'true', 'x-request-id': 'r-9' }));
    const client = testClient(api.fetch);
    const result = await client._transport.request(createBill, { body: {} }).withResponse();
    expect(result).toMatchObject({ data: { Id: 'b1' }, idempotentReplayed: true, requestId: 'r-9', attempts: 1 });
    const raw = await client._transport.request(createBill, { body: {} }).asResponse();
    expect(raw.status).toBe(201);
    expect(await raw.json()).toEqual({ Id: 'b1' });
  });
});

describe('retries', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  test.each([500, 502, 503, 504])('%i is retried with backoff, then succeeds', async (status) => {
    const api = fakeFetch((_c, i) => (i < 2 ? json({ code: status, message: 'boom' }, status) : page([{ Id: 1 }])));
    const onRetry = vi.fn();
    const client = testClient(api.fetch, { ...fast, hooks: { onRetry } });
    const first = await client._transport.list(listBills, { filters: { Id: 'x' } });
    expect(first.data).toEqual([{ Id: 1 }]);
    expect(api.calls).toHaveLength(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ status, reason: 'server_error', attempt: 1 });
  });

  test('gives up after maxRetries with attempts on the error', async () => {
    const api = fakeFetch(() => json({ code: 503, message: 'down' }, 503));
    const client = testClient(api.fetch, { maxRetries: 2 });
    const error = await client._transport.list(listBills, { filters: { Id: 'x' } }).catch((e: unknown) => e);
    expect((error as DataUnavailableError).status).toBe(503);
    expect((error as DataUnavailableError).attempts).toBe(3);
    expect((error as Error).message).toContain('AppFolio 503 on GET /bills: "down"');
  });

  test('network errors are retried, then surface as APIConnectionError with the cause', async () => {
    const api = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const client = testClient(api.fetch, { maxRetries: 1 });
    const error = await client._transport.request(createBill, { body: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
    expect(api.calls).toHaveLength(2);
  });

  test('no retry for 400/403/404/422/701', async () => {
    for (const status of [400, 403, 404, 422, 701]) {
      const api = fakeFetch(() => statusResponse(status, { code: status, message: 'no' }));
      const client = testClient(api.fetch);
      await expect(client._transport.request(createBill, { body: {} })).rejects.toMatchObject({ status, attempts: 1 });
      expect(api.calls).toHaveLength(1);
    }
  });

  test('the same Idempotency-Key is reused across every retry of one call', async () => {
    const api = fakeFetch((_c, i) =>
      i === 0 ? json({}, 500) : i === 1 ? json({}, 409, { 'retry-after': '0' }) : json({ Id: 'b' }, 201),
    );
    const client = testClient(api.fetch);
    await client._transport.request(createBill, { body: {} });
    const keys = api.calls.map((c) => c.headers.get('idempotency-key'));
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^afsdk_/);
    await client._transport.request(createBill, { body: {} });
    expect(api.calls[3]?.headers.get('idempotency-key')).not.toBe(keys[0]);
  });

  test('a caller-supplied key is validated and sent', async () => {
    const api = fakeFetch(() => json({ Id: 'b' }, 201));
    const client = testClient(api.fetch);
    await client._transport.request(createBill, { body: {} }, { idempotencyKey: 'invoice-42' });
    expect(api.calls[0]?.headers.get('idempotency-key')).toBe('invoice-42');
    await expect(
      client._transport.request(createBill, { body: {} }, { idempotencyKey: 'x'.repeat(300) }),
    ).rejects.toBeInstanceOf(AppFolioConfigError);
  });

  test('409 without Retry-After is not retried', async () => {
    const api = fakeFetch(() => json({ code: 409, message: 'busy' }, 409));
    const client = testClient(api.fetch);
    await expect(client._transport.request(updateBill, { pathArgs: ['b1'], body: {} })).rejects.toMatchObject({
      status: 409,
    });
    expect(api.calls).toHaveLength(1);
  });

  test('IdempotencyKeyReuseError on 422 key reuse', async () => {
    const api = fakeFetch(() =>
      json({ code: 422, message: 'Idempotency-Key reuse with different request body is not allowed' }, 422),
    );
    const client = testClient(api.fetch);
    const error = await client._transport.request(createBill, { body: {} }).catch((e: unknown) => e);
    expect((error as Error).name).toBe('IdempotencyKeyReuseError');
    expect(error).toBeInstanceOf(UnprocessableEntityError);
  });

  test('OAuth 401: invalidate, fetch a fresh token, retry once (even with maxRetries 0); a second 401 throws', async () => {
    const api = fakeFetch((_c, i) => (i === 0 ? text('HTTP Token: Access denied.', 401) : page([])));
    const client = testClient(api.fetch, { maxRetries: 0 });
    await client._transport.list(listBills, { filters: { Id: 'x' } });
    expect(api.calls.map((c) => c.headers.get('authorization'))).toEqual(['Bearer tok-1', 'Bearer tok-2']);

    const always = fakeFetch(() => text('HTTP Token: Access denied.', 401));
    const client2 = testClient(always.fetch);
    const error = await client2._transport.list(listBills, { filters: { Id: 'x' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as AuthenticationError).hint).toContain('allowed on database db-1');
    expect(always.calls).toHaveLength(2);
  });
});

describe('rate limiting in the pipeline', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00.000Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  test('a 429 pauses every request on the credential until Retry-After', async () => {
    const api = fakeFetch((_c, i) => (i === 0 ? json({}, 429, { 'retry-after': '11' }) : page([])));
    const client = testClient(api.fetch);
    const other = client.withDatabase('db-2');
    const first = client._transport.list(listBills, { filters: { Id: 'x' } });
    await vi.advanceTimersByTimeAsync(10);
    const second = other._transport.list(listBills, { filters: { Id: 'y' } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.calls).toHaveLength(1); // the sibling client is paused too
    expect(client.rateLimit.status().pausedUntil).not.toBeNull();
    await vi.advanceTimersByTimeAsync(6_000);
    await Promise.all([first, second]);
    expect(api.calls).toHaveLength(3);
  });

  test('Retry-After beyond maxRetryAfter fails fast with RateLimitError (hourly window)', async () => {
    const api = fakeFetch(() => json({ code: 429, message: 'Too Many Requests' }, 429, { 'retry-after': '2700' }));
    const client = testClient(api.fetch);
    const error = await client._transport.list(listBills, { filters: { Id: 'x' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ retryAfter: 2700, window: 'hour', attempts: 1 });
    // Other callers now fail fast too instead of queueing for 45 minutes.
    await expect(client._transport.list(listBills, { filters: { Id: 'y' } })).rejects.toBeInstanceOf(RateLimitError);
    expect(api.calls).toHaveLength(1);
  });

  test('533 maintenance waits Retry-After, then retries', async () => {
    const api = fakeFetch((_c, i) => (i === 0 ? json({ code: 533 }, 533, { 'retry-after': '30' }) : page([{ Id: 1 }])));
    const client = testClient(api.fetch);
    const result = client._transport.list(listBills, { filters: { Id: 'x' } });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(api.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await result).data).toEqual([{ Id: 1 }]);
  });

  test('gl_details runs one at a time and at most 5 per 15s', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const api = fakeFetch(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 100));
      inFlight--;
      return page([]);
    });
    const client = testClient(api.fetch, { maxRetryAfter: 120 });
    const filters = { DateFrom: '2026-01-01', DateTo: '2026-01-31', PropertyId: 'p' };
    const calls = Array.from({ length: 6 }, () => client._transport.list(listGlDetails, { filters }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.calls).toHaveLength(5);
    expect(maxInFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.all(calls);
    expect(api.calls).toHaveLength(6);
  });

  test('per-attempt timeout → APIConnectionTimeoutError after retries', async () => {
    const api = fakeFetch(() => new Promise<Response>(() => {}));
    const client = testClient(api.fetch, { timeout: 1000, maxRetries: 1 });
    const result = client._transport.list(listBills, { filters: { Id: 'x' } }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await result).toBeInstanceOf(APIConnectionTimeoutError);
    expect(api.calls).toHaveLength(2);
  });

  test('abort during the retry sleep and during the rate-limit wait', async () => {
    const api = fakeFetch(() => json({}, 533, { 'retry-after': '30' }));
    const client = testClient(api.fetch);
    const controller = new AbortController();
    const result = client._transport
      .list(listBills, { filters: { Id: 'x' } }, { signal: controller.signal })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect(await result).toBeInstanceOf(APIUserAbortError);

    const paused = testClient(fakeFetch(() => page([])).fetch);
    paused._transport.shared.limiter.pause(30_000);
    const c2 = new AbortController();
    const waiting = paused._transport
      .list(listBills, { filters: { Id: 'x' } }, { signal: c2.signal })
      .catch((e: unknown) => e);
    c2.abort();
    expect(await waiting).toBeInstanceOf(APIUserAbortError);
  });

  test('abort during fetch', async () => {
    const api = fakeFetch(() => new Promise<Response>(() => {}));
    const client = testClient(api.fetch);
    const controller = new AbortController();
    const result = client._transport
      .request(createBill, { body: {} }, { signal: controller.signal })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBeInstanceOf(APIUserAbortError);
  });
});

describe('pagination', () => {
  test('follows next_page_path verbatim against the API origin, never re-sending filters', async () => {
    const api = fakeFetch((call) =>
      call.url.includes('page[number]=2')
        ? page([{ Id: 3 }])
        : page([{ Id: 1 }, { Id: 2 }], '/api/v0/bills?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&page[number]=2'),
    );
    const client = testClient(api.fetch, { baseURL: 'https://api.appfolio.com/api/v0/' });
    const ids: number[] = [];
    for await (const bill of client._transport.list<{ Id: number }>(listBills, {
      filters: { LastUpdatedAtFrom: AppFolio.EPOCH },
    })) {
      ids.push(bill.Id);
    }
    expect(ids).toEqual([1, 2, 3]);
    expect(api.calls[1]?.url).toBe(
      'https://api.appfolio.com/api/v0/bills?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&page[number]=2',
    );
  });

  test('awaiting gives the first page; pages(), first() and toArray()', async () => {
    const api = fakeFetch((call) =>
      call.url.includes('p=2') ? page([{ Id: 3 }]) : page([{ Id: 1 }, { Id: 2 }], '/api/v0/bills?p=2'),
    );
    const client = testClient(api.fetch);
    const list = () => client._transport.list<{ Id: number }>(listBills, { filters: { Id: 'x' } });
    const first = await list();
    expect(first.data).toHaveLength(2);
    expect(first.hasNextPage()).toBe(true);
    expect(first.nextPagePath).toBe('/api/v0/bills?p=2');
    const second = await first.getNextPage();
    expect(second.hasNextPage()).toBe(false);
    await expect(second.getNextPage()).rejects.toThrow(/No next page/);
    expect((await list().first())?.Id).toBe(1);
    expect(await list().toArray({ limit: 2 })).toEqual([{ Id: 1 }, { Id: 2 }]);
    await expect(list().toArray({ cap: 2 })).rejects.toThrow(/stopped at 2 items/);
    const counts: number[] = [];
    for await (const p of list().pages()) counts.push(p.data.length);
    expect(counts).toEqual([2, 1]);
  });

  test('bare arrays are a single page', async () => {
    const client = testClient(fakeFetch(() => json([{ Id: 1 }])).fetch);
    const p = await client._transport.list(listBills, { filters: { Id: 'x' } });
    expect(p.data).toEqual([{ Id: 1 }]);
    expect(p.hasNextPage()).toBe(false);
  });

  test('a repeated next_page_path throws PaginationLoopError', async () => {
    const client = testClient(fakeFetch(() => page([{ Id: 1 }], '/api/v0/bills?page[number]=2')).fetch);
    await expect(client._transport.list(listBills, { filters: { Id: 'x' } }).toArray()).rejects.toBeInstanceOf(
      PaginationLoopError,
    );
  });

  test('ID lists above maxIdsPerRequest are fetched in chunks and merged in order', async () => {
    const api = fakeFetch((call) => {
      const ids = (new URL(call.url).searchParams.get('filters[Id]') ?? '').split(',');
      return page(ids.map((Id) => ({ Id })));
    });
    const client = testClient(api.fetch, { maxIdsPerRequest: 2 });
    const all = await client._transport
      .list<{ Id: string }>(listBills, { filters: { Id: ['a', 'b', 'c', 'd', 'e'] } })
      .toArray();
    expect(all.map((b) => b.Id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(api.calls).toHaveLength(3);
  });
});

describe('responses', () => {
  test('sensitive fields are stripped by default, kept with sensitiveFields: include', async () => {
    const body = () =>
      page([
        {
          Id: 't',
          SocialSecurityNumber: '123-45-6789',
          BirthDate: '1990-01-01',
          Emergency: { SocialSecurityNumber: 'x' },
          Applicants: [{ BirthDate: 'y' }],
        },
      ]);
    const p = await testClient(fakeFetch(body).fetch)._transport.list(listTenants, { filters: { Id: 't' } });
    expect(p.data[0]).toEqual({ Id: 't', Emergency: {}, Applicants: [{}] });
    expect(JSON.stringify(await p.response.json())).not.toContain('123-45');
    const kept = await testClient(fakeFetch(body).fetch, { sensitiveFields: 'include' })._transport.list(listTenants, {
      filters: { Id: 't' },
    });
    expect(kept.data[0]).toMatchObject({ SocialSecurityNumber: '123-45-6789' });
  });

  test('strictResponses validates against the generated JSON Schema', async () => {
    const meta: OperationMeta = { ...listBills, responseType: 'Bill' };
    const bad = () => page([{ Id: 42 }]);
    await expect(
      testClient(fakeFetch(bad).fetch, { strictResponses: true })._transport.list(meta, { filters: { Id: 'x' } }),
    ).rejects.toBeInstanceOf(ResponseValidationError);
    const warn = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    await testClient(fakeFetch(bad).fetch, { strictResponses: 'warn', logger, logLevel: 'warn' })._transport.list(
      meta,
      {
        filters: { Id: 'x' },
      },
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('differs from the spec');
  });

  test('deprecated operations warn once per process and fire onDeprecation', async () => {
    const warn = vi.fn();
    const onDeprecation = vi.fn();
    const meta: OperationMeta = {
      ...createBill,
      id: 'bulkCreateBill',
      name: 'bulkCreate',
      deprecated: 'Use appfolio.bills.bulkCreateAsync().',
    };
    const client = testClient(fakeFetch(() => json({ data: [] }, 202)).fetch, {
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      logLevel: 'warn',
      hooks: { onDeprecation },
    });
    await client._transport.request(meta, { body: { data: [] } });
    await client._transport.request(meta, { body: { data: [] } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(onDeprecation).toHaveBeenCalledWith({
      operation: 'bills.bulkCreate',
      message: expect.stringContaining('bulkCreateAsync'),
    });
  });

  test('error messages never include the query string (filter values can be personal data)', async () => {
    const client = testClient(fakeFetch(() => json({ code: 404, message: 'Not found' }, 404)).fetch);
    const error = (await client._transport
      .list(listBills, { filters: { Id: 'pat.lee@example.org' } })
      .catch((e: unknown) => e)) as NotFoundError;
    expect(error.message).toBe(
      'AppFolio 404 on GET /bills: "Not found" — hint: Check the ID in the path exists (appfolio.bills.retrieve(id) or .list({ filters: { Id } })).',
    );
    expect(JSON.stringify(error.toJSON())).not.toContain('jane');
  });
});

describe('PATCH serialization', () => {
  test('PATCHes to the same record run one at a time; different records in parallel', async () => {
    const log: string[] = [];
    const api = fakeFetch(async (call) => {
      const id = call.url.split('/').pop();
      log.push(`start ${id}`);
      await new Promise((r) => setTimeout(r, 20));
      log.push(`end ${id}`);
      return json({ Id: id });
    });
    const client = testClient(api.fetch);
    await Promise.all([
      client._transport.request(updateBill, { pathArgs: ['b1'], body: { A: 1 } }),
      client._transport.request(updateBill, { pathArgs: ['b1'], body: { A: 2 } }),
      client._transport.request(updateBill, { pathArgs: ['b2'], body: { A: 3 } }),
    ]);
    expect(log.indexOf('end b1')).toBeLessThan(log.lastIndexOf('start b1'));
    expect(log.indexOf('start b2')).toBeLessThan(log.indexOf('end b1'));
  });
});

describe('client construction', () => {
  test('missing configuration names the exact environment variables', () => {
    expect(() => new AppFolio({ fetch: fakeFetch(() => page([])).fetch, clientId: undefined })).toThrow(
      /APPFOLIO_CLIENT_ID \(or clientId\), APPFOLIO_CLIENT_SECRET \(or clientSecret\), APPFOLIO_DEVELOPER_ID \(or developerId\), APPFOLIO_DATABASE_ID/,
    );
    expect(
      () =>
        new AppFolio({
          clientId: 'a',
          clientSecret: 'b',
          developerId: 'c',
          auth: 'basic',
          logLevel: 'off',
          fetch: fakeFetch(() => page([])).fetch,
        }),
    ).not.toThrow();
  });

  test('reads APPFOLIO_* environment variables', () => {
    vi.stubEnv('APPFOLIO_CLIENT_ID', 'env-id');
    vi.stubEnv('APPFOLIO_CLIENT_SECRET', 'env-secret');
    vi.stubEnv('APPFOLIO_DEVELOPER_ID', 'env-dev');
    vi.stubEnv('APPFOLIO_DATABASE_ID', 'env-db');
    try {
      const client = new AppFolio({ fetch: fakeFetch(() => page([])).fetch, logLevel: 'off' });
      expect(client.databaseId).toBe('env-db');
      expect(client.auth).toBe('oauth');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('APPFOLIO_AUTH=basic selects Basic Auth (like the CLI); an explicit option wins', () => {
    vi.stubEnv('APPFOLIO_AUTH', 'basic');
    try {
      const options = {
        clientId: 'a',
        clientSecret: 'b',
        developerId: 'c',
        fetch: fakeFetch(() => page([])).fetch,
        logLevel: 'off' as const,
      };
      expect(new AppFolio(options).auth).toBe('basic');
      expect(new AppFolio({ ...options, auth: 'oauth', databaseId: 'd' }).auth).toBe('oauth');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('refuses to run in a browser unless dangerouslyAllowBrowser', () => {
    const g = globalThis as Record<string, unknown>;
    g.window = {};
    g.document = {};
    try {
      expect(() => testClient(fakeFetch(() => page([])).fetch)).toThrow(/must run on the server/);
      expect(() => testClient(fakeFetch(() => page([])).fetch, { dangerouslyAllowBrowser: true })).not.toThrow();
    } finally {
      delete g.window;
      delete g.document;
    }
  });

  test('withDatabase / withOptions share the token and the limiter', async () => {
    const api = fakeFetch(() => page([]));
    const client = testClient(api.fetch);
    const practice = client.withDatabase('practice-db');
    const quick = practice.withOptions({ maxRetries: 0 });
    await client._transport.list(listBills, { filters: { Id: 'x' } });
    await quick._transport.list(listBills, { filters: { Id: 'x' } });
    expect(api.tokenRequests).toBe(1);
    expect(api.calls[1]?.headers.get('x-appfolio-database-id')).toBe('practice-db');
    expect(quick._transport.config.maxRetries).toBe(0);
    expect(client.rateLimit.status().second.used).toBe(2);
    expect(quick).toBeInstanceOf(AppFolio);
  });

  test('same client ID, different fetch or secret: separate tokens (no cross-talk between mocks or rotations)', async () => {
    const options = {
      clientId: 'shared-id',
      clientSecret: 'secret',
      developerId: 'd',
      databaseId: 'db',
      logLevel: 'off' as const,
    };
    const first = fakeFetch(() => page([]));
    const second = fakeFetch(() => page([]));
    await new AppFolio({ ...options, fetch: first.fetch })._transport.list(listBills, { filters: { Id: 'x' } });
    // A second client on another fetch (a new mock, a tracing wrapper) gets its token through its own fetch.
    await new AppFolio({ ...options, fetch: second.fetch })._transport.list(listBills, { filters: { Id: 'x' } });
    expect([first.tokenRequests, second.tokenRequests]).toEqual([1, 1]);
    // Same fetch and secret: shared, no new token request.
    await new AppFolio({ ...options, fetch: first.fetch })._transport.list(listBills, { filters: { Id: 'x' } });
    expect(first.tokenRequests).toBe(1);
    // A rotated secret never reuses the old secret's manager.
    await new AppFolio({ ...options, clientSecret: 'rotated', fetch: first.fetch })._transport.list(listBills, {
      filters: { Id: 'x' },
    });
    expect(first.tokenRequests).toBe(2);
  });

  test('static members', () => {
    expect(AppFolio.EPOCH).toBe('1970-01-01T00:00:00Z');
    expect(AppFolio.SPEC_VERSION).toBe('2026-12-09');
    expect(
      new AppFolio.NotFoundError({
        status: 404,
        method: 'GET',
        path: '/x',
        headers: new Headers(),
        body: undefined,
        attempts: 1,
        hint: undefined,
      }),
    ).toBeInstanceOf(AppFolio.APIError);
  });
});
