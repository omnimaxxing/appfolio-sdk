/**
 * The acceptance examples end to end against the mock AppFolio, plus fault scenarios.
 * Fake timers drive rate-limit waits, retries and job polling, so nothing here really sleeps.
 */
import { AppFolio, type ClientOptions } from 'appfolio-sdk';
import { createMockAppFolio, type MockAppFolioOptions } from 'appfolio-sdk/testing';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryDb } from '../src/db.ts';
import {
  bulkCharges,
  createBillWithPdf,
  firstLeaseOrWarn,
  glTotalCents,
  incrementalVendorSync,
  practiceClient,
} from '../src/examples.ts';

let n = 0;
function setup(mockOptions: MockAppFolioOptions = {}, clientOptions: ClientOptions = {}) {
  const mock = createMockAppFolio({ seed: 7, ...mockOptions });
  const appfolio = new AppFolio({
    clientId: `example-${++n}`,
    clientSecret: 'secret',
    developerId: 'dev',
    databaseId: 'db-prod',
    fetch: mock.fetch,
    logLevel: 'off',
    ...clientOptions,
  });
  return { mock, appfolio };
}

/** Runs `work` while advancing fake time, so waits inside the SDK complete. */
async function drive<T>(work: Promise<T>, stepMs = 1_000, maxMs = 30 * 60_000): Promise<T> {
  let done = false;
  let result: T | undefined;
  let failure: unknown;
  work.then(
    (value) => {
      done = true;
      result = value;
    },
    (error: unknown) => {
      done = true;
      failure = error;
    },
  );
  for (let elapsed = 0; !done && elapsed < maxMs; elapsed += stepMs) await vi.advanceTimersByTimeAsync(stepMs);
  if (!done) throw new Error(`work did not finish within ${maxMs}ms of fake time`);
  if (failure) throw failure;
  return result as T;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(Date.parse('2026-12-09T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('§9 examples against the mock', () => {
  test('1. incremental sync: full import, then only what changed', async () => {
    const { mock, appfolio } = setup({ records: { vendors: 40 } });
    const db = memoryDb();
    expect(await drive(incrementalVendorSync(appfolio, db))).toBe(40);
    const cursor = db.cursors.get('vendors') as string;
    expect(cursor).toBe('2026-12-09T11:59:00Z'); // sync start minus syncCursor's 60-second overlap
    const changed = mock.state.records('vendors')[3] as Record<string, unknown>;
    changed.LastUpdatedAt = '2026-12-09T12:30:00Z';
    expect(await drive(incrementalVendorSync(appfolio, db))).toBe(1);
    expect(mock.state.requests.every((r) => r.query.includes('filters[IncludeHidden]=true'))).toBe(true);
    expect(mock.state.rateLimited).toBe(0);
  });

  test('2. GL details: >300 properties chunked, 1,500-row pages, serial, accrual, no 429s', async () => {
    const { mock, appfolio } = setup({ records: { properties: 320, glDetails: 0 } });
    const properties = mock.state.records('properties');
    const rows = Array.from({ length: 3_200 }, (_, i) => ({
      PropertyId: properties[i % properties.length]?.Id,
      Debit: '1,000.25',
      Credit: '0.00',
      Date: '08/27/2026',
    }));
    mock.state.insert('glDetails', rows);
    const ids = properties.map((p) => p.Id as string);
    const total = await drive(glTotalCents(appfolio, ids));
    expect(total).toBe(3_200 * 100_025);
    const gl = mock.state.requests.filter((r) => r.path === '/gl_details');
    expect(gl.length).toBeGreaterThanOrEqual(3); // 2 ID chunks, the first spanning 2 pages
    expect(gl.every((r) => !r.query.includes('page[size]'))).toBe(true);
    expect(gl.every((r) => r.query.includes('filters[AccountingBasis]=Accrual'))).toBe(true);
    expect(mock.state.rateLimited).toBe(0);
  });

  test('3. create a bill with a PDF; resubmitting the same invoice replays instead of duplicating', async () => {
    const { mock, appfolio } = setup();
    const invoice = {
      id: 'INV-1001',
      vendorId: mock.state.records('vendors')[0]?.Id as string,
      propertyId: mock.state.records('properties')[0]?.Id as string,
      glAccountId: mock.state.records('glAccounts')[0]?.Id as string,
      amount: '1250.00',
    };
    const pdf = new TextEncoder().encode('%PDF-1.7 synthetic');
    const before = mock.state.records('bills').length;
    const first = await drive(createBillWithPdf(appfolio, invoice, pdf));
    const second = await drive(createBillWithPdf(appfolio, invoice, pdf));
    expect(second).toBe(first);
    expect(mock.state.records('bills').length).toBe(before + 1);
    const posts = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/bills');
    expect(posts.map((r) => [r.idempotencyKey, r.replayed])).toEqual([
      ['invoice-INV-1001', false],
      ['invoice-INV-1001', true],
    ]);
    const attachment = mock.state.records('bills.attachments').at(-1);
    expect(attachment).toMatchObject({
      BillId: first,
      EntityId: first,
      Name: 'invoice.pdf',
      ContentType: 'application/pdf',
    });
  });

  test('4. bulk + job: succeeded and failed records reported', async () => {
    const { mock, appfolio } = setup();
    const db = memoryDb();
    const rows = [
      { ReferenceId: 'ok-1', Amount: '50.00' },
      { ReferenceId: 'fail-2', Amount: '75.00' },
    ] as unknown as Parameters<typeof bulkCharges>[2];
    const outcome = await drive(bulkCharges(appfolio, db, rows));
    expect(outcome).toEqual({ succeeded: 1, failed: ['Requested parameter (fail-2) not found.'] });
    expect(db.jobIds).toHaveLength(1);
    expect(mock.state.jobs.get(db.jobIds[0] as string)?.Status).toBe('finished');
  });

  test('5. errors: a 403 endpoint is handled with a hint', async () => {
    const { appfolio } = setup({ forbidden: ['leases'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await drive(firstLeaseOrWarn(appfolio))).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain("isn't entitled to this endpoint");
    warn.mockRestore();
  });

  test('6. a second database uses the same credential with its own database header', async () => {
    const { mock, appfolio } = setup({ databases: ['db-prod', 'db-practice'] });
    const practice = practiceClient(appfolio, 'db-practice');
    await drive(practice.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).first());
    await drive(appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).first());
    expect(mock.state.requests.map((r) => r.databaseId)).toEqual(['db-practice', 'db-prod']);
    const stranger = practiceClient(appfolio, 'db-unknown');
    await expect(drive(stranger.vendors.list({ filters: { Id: 'x' } }).first())).rejects.toBeInstanceOf(
      AppFolio.AuthenticationError,
    );
  });
});

describe('fault scenarios', () => {
  test('429 storm from injected faults: the client pauses and recovers', async () => {
    const { mock, appfolio } = setup(
      { faults: { '/vendors': [{ status: 429, retryAfter: 2, times: 3 }] } },
      { maxRetries: 5 },
    );
    const vendors = await drive(appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).toArray());
    expect(vendors).toHaveLength(25);
    expect(mock.state.requests.map((r) => r.status)).toEqual([429, 429, 429, 200]);
  });

  test('a client configured above AppFolio limits gets real 429s and still finishes', async () => {
    const { mock, appfolio } = setup(
      { records: { units: 200 } },
      { rateLimit: { perSecond: 100, maxConcurrency: 20 }, maxRetries: 10 },
    );
    const ids = mock.state.records('units').map((u) => u.Id as string);
    const results = await drive(Promise.all(ids.slice(0, 40).map((id) => appfolio.units.retrieve(id))));
    expect(results).toHaveLength(40);
    expect(mock.state.rateLimited).toBeGreaterThan(0);
  });

  test('533 maintenance: retried after Retry-After until it clears', async () => {
    const { mock, appfolio } = setup();
    mock.maintenance(20);
    setTimeout(() => mock.endMaintenance(), 30_000);
    const page = await drive(appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }));
    expect(page.data.length).toBeGreaterThan(0);
    expect(mock.state.requests.filter((r) => r.status === 533).length).toBeGreaterThanOrEqual(1);
  });

  test('503 twice, then success', async () => {
    const { mock, appfolio } = setup({ faults: { getVendors: [{ status: 503, times: 2 }] } });
    await drive(appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }));
    expect(mock.state.requests.map((r) => r.status)).toEqual([503, 503, 200]);
  });

  test('a failed job rejects with JobFailedError', async () => {
    const { mock, appfolio } = setup();
    const job = await drive(appfolio.charges.bulkCreateAsync({ data: [{ Amount: '1.00' }] as never }));
    mock.failJob(job.id, 'Job failed to complete');
    await expect(drive(job.wait())).rejects.toBeInstanceOf(AppFolio.JobFailedError);
  });

  test('an expired job rejects with JobExpiredError', async () => {
    const { mock, appfolio } = setup();
    const job = await drive(appfolio.vendors.bulkCreate({ data: [{}] as never }));
    mock.expireJob(job.id);
    await expect(drive(job.wait())).rejects.toBeInstanceOf(AppFolio.JobExpiredError);
  });

  test('701: the integration is disabled; not retried', async () => {
    const { mock, appfolio } = setup();
    mock.disableIntegration();
    await expect(drive(appfolio.vendors.list({ filters: { Id: 'x' } }).first())).rejects.toBeInstanceOf(
      AppFolio.IntegrationDisabledError,
    );
    expect(mock.state.requests).toHaveLength(1);
  });

  test('expired tokens mid-sync: the client refreshes and continues', async () => {
    const { mock, appfolio } = setup({ records: { vendors: 30 } });
    const first = await drive(
      appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH }, page: { size: 10 } }),
    );
    mock.expireTokens();
    const second = await drive(first.getNextPage());
    expect(second.data).toHaveLength(10);
    expect(mock.state.requests.map((r) => r.status)).toEqual([200, 401, 200]);
  });

  test('a network drop on a write is retried with the same Idempotency-Key', async () => {
    const { mock, appfolio } = setup({ faults: { createVendor: [{ network: true }] } });
    const created = await drive(appfolio.vendors.create({ CompanyName: 'Acme' } as never));
    expect(created.Id).toBeTruthy();
    const posts = mock.state.requests.filter((r) => r.operationId === 'createVendor');
    expect(posts).toHaveLength(2);
    expect(new Set(posts.map((r) => r.idempotencyKey)).size).toBe(1);
  });

  test('webhooks signed by the mock verify with appfolio.webhooks', async () => {
    const { mock, appfolio } = setup();
    const event = {
      client_id: 'example',
      event_id: 'e1',
      topic: 'vendors',
      event_type: 'update',
      resource_id: 'v1',
      event_timestamp: '2026-12-09T11:59:00Z',
      message_sent_at: '2026-12-09T11:59:30Z',
      database_id: 'db-prod',
    };
    const { body, headers } = await mock.signWebhook(event);
    const request = new Request('https://example.com/webhook', { method: 'POST', headers, body });
    expect(await appfolio.webhooks.verifyRequest(request)).toEqual(event);
  });
});
