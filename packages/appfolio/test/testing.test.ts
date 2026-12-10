/** The mock's own AppFolio behaviors, checked with raw fetch calls (no SDK in between). */
import { describe, expect, test } from 'vitest';
import { createMockAppFolio } from '../src/testing/index.ts';

const API = 'https://api.appfolio.com/api/v0';

async function session(mock: ReturnType<typeof createMockAppFolio>) {
  const token = (await (
    await mock.fetch('https://api.appfolio.com/oauth/token', {
      method: 'POST',
      body: 'grant_type=client_credentials&client_id=id&client_secret=s',
    })
  ).json()) as { access_token: string; expires_in: number };
  const headers = {
    Authorization: `Bearer ${token.access_token}`,
    'X-AppFolio-Developer-ID': 'dev',
    'X-AppFolio-Database-ID': 'db',
  };
  return {
    token,
    get: (path: string) => mock.fetch(`${API}${path}`, { headers }),
    send: (method: string, path: string, body: unknown, extra: Record<string, string> = {}) =>
      mock.fetch(`${API}${path}`, {
        method,
        headers: { ...headers, 'content-type': 'application/json', ...extra },
        body: JSON.stringify(body),
      }),
  };
}

describe('mock AppFolio', () => {
  test('token endpoint and plain-text 401s', async () => {
    const mock = createMockAppFolio();
    const { token, get } = await session(mock);
    expect(token.expires_in).toBe(300);
    expect((await get('/vendors?filters[Id]=00000000-0000-4000-8000-000000000063')).status).toBe(200);
    const anonymous = await mock.fetch(`${API}/vendors?filters[Id]=00000000-0000-4000-8000-000000000063`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).toBe('HTTP Token: Access denied.');
    const basic = await mock.fetch(`${API}/vendors?filters[Id]=00000000-0000-4000-8000-000000000063`, {
      headers: { Authorization: `Basic ${btoa('id:')}`, 'X-AppFolio-Developer-ID': 'dev' },
    });
    expect(await basic.text()).toBe('HTTP Basic: Access denied.');
  });

  test('required filters, page size rules and next_page_path carrying the filters', async () => {
    const mock = createMockAppFolio({ records: { vendors: 5 } });
    const { get } = await session(mock);
    const missing = await get('/gl_details?filters[DateFrom]=2026-01-01&filters[DateTo]=2026-02-01');
    expect(await missing.json()).toEqual({ code: 422, message: 'Required filter PropertyId is missing.' });
    expect(
      (
        await get(
          '/gl_details?filters[DateFrom]=a&filters[DateTo]=b&filters[PropertyId]=00000000-0000-4000-8000-000000000062&page[size]=10',
        )
      ).status,
    ).toBe(400);
    const first = (await (
      await get('/vendors?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&page[size]=2')
    ).json()) as {
      data: unknown[];
      next_page_path: string;
    };
    expect(first.data).toHaveLength(2);
    expect(first.next_page_path).toBe(
      '/api/v0/vendors?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&page[size]=2&page[number]=2',
    );
    const last = (await (
      await get('/vendors?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&page[size]=2&page[number]=3')
    ).json()) as {
      next_page_path: string | null;
    };
    expect(last.next_page_path).toBeNull();
  });

  test('LastUpdatedAtFrom is exclusive to the second, like live AppFolio', async () => {
    const mock = createMockAppFolio({ records: { vendors: 1 } });
    const vendor = mock.state.records('vendors')[0] as { Id: string; LastUpdatedAt: string };
    const { get } = await session(mock);
    const ids = async (from: string) =>
      (
        (await (await get(`/vendors?filters[LastUpdatedAtFrom]=${from}`)).json()) as { data: { Id: string }[] }
      ).data.map((v) => v.Id);
    const at = Date.parse(vendor.LastUpdatedAt);
    const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
    expect(await ids(iso(at))).toEqual([]);
    expect(await ids(iso(at - 1000))).toEqual([vendor.Id]);
  });

  test('deterministic synthetic data with linked IDs', () => {
    const a = createMockAppFolio({ seed: 3 }).state.records('glDetails');
    const b = createMockAppFolio({ seed: 3 }).state.records('glDetails');
    expect(a).toEqual(b);
    const mock = createMockAppFolio({ seed: 3 });
    const propertyIds = new Set(mock.state.records('properties').map((p) => p.Id));
    expect(mock.state.records('glDetails').every((row) => propertyIds.has(row.PropertyId))).toBe(true);
    expect(String(mock.state.records('glDetails')[0]?.Date)).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(String(mock.state.records('glDetails')[0]?.Debit)).toMatch(/^[\d,]+\.\d{2}$/);
  });

  test('idempotency: replay, different body → 422, invalid key → 400', async () => {
    const mock = createMockAppFolio();
    const { send } = await session(mock);
    const first = await send('POST', '/vendors', { CompanyName: 'A' }, { 'Idempotency-Key': 'k1' });
    const replay = await send('POST', '/vendors', { CompanyName: 'A' }, { 'Idempotency-Key': 'k1' });
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual(await first.json());
    const reuse = await send('POST', '/vendors', { CompanyName: 'B' }, { 'Idempotency-Key': 'k1' });
    expect(await reuse.json()).toEqual({
      code: 422,
      message: 'Idempotency-Key reuse with different request body is not allowed',
    });
    expect((await send('POST', '/vendors', {}, { 'Idempotency-Key': 'x'.repeat(300) })).status).toBe(400);
  });

  test('fixed-window rate limits answer 429 with Retry-After', async () => {
    const mock = createMockAppFolio({ rateLimits: { perSecond: 2 } });
    const { get } = await session(mock);
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 3; i++) {
      const response = await get('/vendors?filters[Id]=00000000-0000-4000-8000-000000000063');
      statuses.push(response.status);
      retryAfter ??= response.headers.get('retry-after');
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect(retryAfter).toBe('1');
    expect(mock.state.rateLimited).toBe(1);
  });

  test('701 is surfaced even though Response cannot normally carry it', async () => {
    const mock = createMockAppFolio();
    const { get } = await session(mock);
    mock.disableIntegration();
    const response = await get('/vendors?filters[Id]=00000000-0000-4000-8000-000000000063');
    expect(response.status).toBe(701);
    expect(response.ok).toBe(false);
  });
});
