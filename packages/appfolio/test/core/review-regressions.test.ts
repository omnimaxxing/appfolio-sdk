/**
 * Regressions for defects found in the pre-release runtime review.
 * Each test failed before its fix.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CachedToken } from '../../src/core/auth.ts';
import { AppFolioConfigError, UnprocessableEntityError } from '../../src/core/errors.ts';
import { AppFolio } from '../../src/generated/client.ts';
import { createMockAppFolio } from '../../src/testing/index.ts';
import { createWebhookVerifier } from '../../src/webhooks/index.ts';
import { fakeFetch, json, listBills, resetAll, testClient, text, updateBill } from '../helpers.ts';

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

const credentials = {
  clientId: 'id',
  clientSecret: 'secret',
  developerId: 'dev',
  databaseId: 'db',
  logLevel: 'off',
} as const;
const page = (data: unknown[], next: string | null = null) => json({ data, next_page_path: next });

function mockClient(mock = createMockAppFolio({ seed: 2 })) {
  return { mock, appfolio: new AppFolio({ ...credentials, clientId: `id-${Math.random()}`, fetch: mock.fetch }) };
}

describe('jobs', () => {
  test('a throwing onProgress rejects only its own wait; other waits and the poller keep going', async () => {
    const { appfolio } = mockClient();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const a = await appfolio.vendors.bulkCreate({
        data: [{ ReferenceId: 'a', IsCompany: true, UseCompanyNameAsTaxpayerName: true }],
      });
      const b = await appfolio.vendors.bulkCreate({
        data: [{ ReferenceId: 'b', IsCompany: true, UseCompanyNameAsTaxpayerName: true }],
      });
      const boom = new Error('progress handler bug');
      const waitA = a.wait({
        pollInterval: 20,
        onProgress: () => {
          throw boom;
        },
      });
      const waitB = b.wait({ pollInterval: 20, timeout: 5_000 });
      await expect(waitA).rejects.toBe(boom);
      await expect(waitB).resolves.toMatchObject({ counts: { succeeded: 1 } });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('a job ID that is not a UUID is rejected at once, without joining the shared poll', async () => {
    const { mock, appfolio } = mockClient();
    await expect(appfolio.jobs.wait('typo')).rejects.toBeInstanceOf(AppFolioConfigError);
    expect(mock.state.requests.filter((r) => r.path.endsWith('/jobs'))).toHaveLength(0);
  });

  test('a batched poll that AppFolio rejects is split: only the bad ID fails, the others finish', async () => {
    const mock = createMockAppFolio({ seed: 3 });
    const bad = '00000000-0000-4000-8000-0000000000ba';
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/jobs') && decodeURIComponent(url).includes(bad)) {
        return Promise.resolve(json({ code: 422, message: 'Invalid value passed.' }, 422));
      }
      return mock.fetch(input, init);
    };
    const appfolio = new AppFolio({ ...credentials, clientId: 'split', fetch, maxRetries: 0 });
    const good = await appfolio.vendors.bulkCreate({
      data: [{ ReferenceId: 'g', IsCompany: true, UseCompanyNameAsTaxpayerName: true }],
    });
    const [okResult, badResult] = await Promise.allSettled([
      good.wait({ pollInterval: 20, timeout: 5_000 }),
      appfolio.jobs.wait(bad, { pollInterval: 20, timeout: 5_000 }),
    ]);
    expect(okResult).toMatchObject({ status: 'fulfilled', value: { counts: { succeeded: 1 } } });
    expect(badResult.status === 'rejected' && badResult.reason).toBeInstanceOf(UnprocessableEntityError);
  });

  test('timeout: Infinity means no timeout (not 1 ms)', async () => {
    const { appfolio } = mockClient();
    const job = await appfolio.vendors.bulkCreate({
      data: [{ ReferenceId: 'i', IsCompany: true, UseCompanyNameAsTaxpayerName: true }],
    });
    await expect(job.wait({ pollInterval: 20, timeout: Number.POSITIVE_INFINITY })).resolves.toMatchObject({
      counts: { succeeded: 1 },
    });
  });
});

describe('auth', () => {
  test('with a tokenStore, a 401 does not bring back the token that was just rejected', async () => {
    const stored: CachedToken = { accessToken: 'revoked', expiresIn: 300, expiresAt: Date.now() + 290_000 };
    let current: CachedToken | undefined = stored;
    const store = {
      get: () => current,
      set: (_: string, token: CachedToken) => {
        current = token;
      },
    };
    const api = fakeFetch((call) =>
      call.headers.get('authorization') === 'Bearer revoked' ? text('HTTP Token: Access denied.', 401) : page([]),
    );
    const client = testClient(api.fetch, { tokenStore: store });
    await expect(client._transport.list(listBills, { filters: { Id: 'x' } })).resolves.toBeDefined();
    expect(api.tokenRequests).toBe(1);
    expect(current?.accessToken).toBe('tok-1');
  });

  test('a hung token endpoint gives up after the request timeout', async () => {
    const api = fakeFetch(
      () => page([]),
      () => new Promise<Response>(() => {}) as unknown as Response,
    );
    const hung: typeof fetch = (input, init) =>
      String(input).includes('/oauth/token') ? new Promise<Response>(() => {}) : api.fetch(input, init);
    const client = testClient(hung, { timeout: 200, maxRetries: 0 });
    const started = Date.now();
    await expect(client._transport.list(listBills, { filters: { Id: 'x' } })).rejects.toThrow(/token/i);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(client.rateLimit.status().inFlight ?? 0).toBe(0);
  });

  test('withOptions() with a new fetch or secret gets its own token through its own fetch', async () => {
    const first = fakeFetch(() => page([]));
    const second = fakeFetch(() => page([]));
    const client = new AppFolio({ ...credentials, clientId: 'derive', fetch: first.fetch });
    await client._transport.list(listBills, { filters: { Id: 'x' } });
    await client.withOptions({ fetch: second.fetch })._transport.list(listBills, { filters: { Id: 'x' } });
    expect([first.tokenRequests, second.tokenRequests]).toEqual([1, 1]);
    await client.withOptions({ clientSecret: 'rotated' })._transport.list(listBills, { filters: { Id: 'x' } });
    expect(first.tokenRequests).toBe(2);
    await client.withDatabase('other')._transport.list(listBills, { filters: { Id: 'x' } });
    expect(first.tokenRequests).toBe(2); // same credential and fetch: shared
  });
});

describe('shared state', () => {
  test('separate mocks (separate servers) never share a rate limiter or token', async () => {
    const mockA = createMockAppFolio({ seed: 6 });
    const mockB = createMockAppFolio({ seed: 7 });
    const a = new AppFolio({ ...credentials, clientId: 'same', fetch: mockA.fetch });
    const b = new AppFolio({ ...credentials, clientId: 'same', fetch: mockB.fetch });
    await a.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } });
    await b.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }); // b's token comes from mockB
    expect(b.rateLimit.status().second.used).toBe(1);
  });

  test('one credential shares its limiter and token even through different fetch wrappers (limits are per credential)', async () => {
    const server = fakeFetch(() => page([]));
    const wrap = (): typeof fetch => (input, init) => server.fetch(input, init); // e.g. a per-request inline fetch
    const a = new AppFolio({ ...credentials, clientId: 'one-credential', fetch: wrap() });
    const b = new AppFolio({ ...credentials, clientId: 'one-credential', fetch: wrap() });
    await a._transport.list(listBills, { filters: { Id: 'x' } });
    await b._transport.list(listBills, { filters: { Id: 'x' } });
    expect(a.rateLimit.status().second.used).toBe(2);
    expect(server.tokenRequests).toBe(1);
  });

  test('PATCHes to the same record are serialized across separately constructed clients', async () => {
    let active = 0;
    let maxActive = 0;
    const api = fakeFetch(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return json({});
    });
    const one = testClient(api.fetch);
    const two = new AppFolio({ ...credentials, databaseId: 'db-1', clientId: 'other-client', fetch: api.fetch });
    await Promise.all([
      one._transport.request(updateBill, { pathArgs: ['b1'], body: { Description: 'x' } }),
      two._transport.request(updateBill, { pathArgs: ['b1'], body: { Description: 'y' } }),
    ]);
    expect(maxActive).toBe(1);
  });

  test('webhook signing keys are cached per fetch, not only per JWKS URL', async () => {
    const mockA = createMockAppFolio({ seed: 4 });
    const mockB = createMockAppFolio({ seed: 5 });
    const event = { event_id: 'e1', topic: 'bills', event_type: 'update', resource_id: 'r', database_id: 'db' };
    await createWebhookVerifier({ fetch: mockA.fetch }).verify(
      ...(Object.values(await mockA.signWebhook(event)).slice(0, 2) as [string, string]),
    );
    const signedB = await mockB.signWebhook(event);
    await expect(
      createWebhookVerifier({ fetch: mockB.fetch }).verify(signedB.body, signedB.signature),
    ).resolves.toMatchObject({
      event_id: 'e1',
    });
  });
});

describe('pagination and filters', () => {
  test('a list can be traversed twice, and getNextPage() called twice on one page', async () => {
    const api = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get('page[number]') ?? 1);
      return page([{ Id: `b${n}` }], n < 3 ? `/api/v0/bills?filters[Id]=x&page[number]=${n + 1}` : null);
    });
    const client = testClient(api.fetch);
    const list = client._transport.list<{ Id: string }>(listBills, { filters: { Id: 'x' } });
    expect((await list.toArray()).map((b) => b.Id)).toEqual(['b1', 'b2', 'b3']);
    expect((await list.toArray()).map((b) => b.Id)).toEqual(['b1', 'b2', 'b3']);
    const first = await client._transport.list<{ Id: string }>(listBills, { filters: { Id: 'x' } });
    await first.getNextPage();
    await expect(first.getNextPage()).resolves.toBeDefined();
  });

  test('a multi-value filter string with no values (",") is rejected like an empty list', async () => {
    const api = fakeFetch(() => page([]));
    const client = testClient(api.fetch);
    await expect(client._transport.list(listBills, { filters: { Id: ' , ' } })).rejects.toThrow(AppFolioConfigError);
    expect(api.calls).toHaveLength(0);
  });

  test('a per-request timeout of Infinity means no timeout', async () => {
    const api = fakeFetch(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return page([]);
    });
    const client = testClient(api.fetch);
    await expect(
      client._transport.list(listBills, { filters: { Id: 'x' } }, { timeout: Number.POSITIVE_INFINITY }),
    ).resolves.toBeDefined();
  });
});
