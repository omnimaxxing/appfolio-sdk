import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Job } from '../src/core/jobs.ts';
import { operations } from '../src/generated/operations.ts';
import {
  AppFolio,
  JobExpiredError,
  JobFailedError,
  JobTimeoutError,
  MissingFilterError,
  NotFoundError,
  toFile,
} from '../src/index.ts';
import { fakeFetch, json, resetAll, testClient } from './helpers.ts';

beforeEach(() => resetAll());
afterEach(() => vi.useRealTimers());

const page = (data: unknown[], next: string | null = null) => json({ data, next_page_path: next });

describe('surface', () => {
  test('all 169 operations are reachable as appfolio.<resource>.<method>()', () => {
    const client = testClient(fakeFetch(() => page([])).fetch);
    const missing: string[] = [];
    for (const op of Object.values(operations)) {
      let target: unknown = client;
      for (const part of op.resource.split('.')) target = (target as Record<string, unknown>)[part];
      if (typeof (target as Record<string, unknown> | undefined)?.[op.name] !== 'function')
        missing.push(`${op.resource}.${op.name}`);
    }
    expect(missing).toEqual([]);
    expect(Object.keys(operations)).toHaveLength(169);
  });

  test('top-level resources match the planned tree, and retrieve helpers exist where planned', () => {
    const client = testClient(fakeFetch(() => page([])).fetch);
    for (const name of [
      'bankAccounts',
      'bills',
      'communityAssociations',
      'glDetails',
      'jobs',
      'workOrders',
      'vendors',
    ]) {
      expect(client).toHaveProperty(name);
    }
    expect(typeof client.communityAssociations.homeowners.list).toBe('function');
    expect(typeof client.communityAssociations.violations.attachments.create).toBe('function');
    for (const r of [client.bills, client.vendors, client.tenants, client.leases, client.ownerGroups, client.jobs]) {
      expect(typeof r.retrieve).toBe('function');
    }
    expect(typeof client.jobs.wait).toBe('function');
  });
});

describe('resources', () => {
  test('list sends filters and pages', async () => {
    const api = fakeFetch(() => page([{ Id: 'v1' }]));
    const client = testClient(api.fetch);
    const vendors = await client.vendors
      .list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH, IncludeHidden: true }, page: { size: 50 } })
      .toArray();
    expect(vendors).toEqual([{ Id: 'v1' }]);
    expect(api.calls[0]?.url).toBe(
      'https://api.appfolio.com/api/v0/vendors?filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&filters[IncludeHidden]=true&page[size]=50',
    );
  });

  test('missing required filters are caught at runtime too (for JS callers)', async () => {
    const client = testClient(fakeFetch(() => page([])).fetch);
    // @ts-expect-error filters are required
    await expect(client.bills.list({}).first()).rejects.toBeInstanceOf(MissingFilterError);
  });

  test('retrieve via list sends the ID plus hidden/approval filters, and 404s when empty', async () => {
    const api = fakeFetch((call) => (call.url.includes('filters[Id]=b1') ? page([{ Id: 'b1' }]) : page([])));
    const client = testClient(api.fetch);
    expect(await client.bills.retrieve('b1')).toEqual({ Id: 'b1' });
    expect(api.calls[0]?.url).toBe(
      'https://api.appfolio.com/api/v0/bills?filters[IncludeHidden]=true&filters[ApprovalStatus]=All&filters[Id]=b1',
    );
    const error = await client.bills.retrieve('nope').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as NotFoundError).message).toContain('No bills record has Id nope');
    await expect(client.bills.retrieve('a,b')).rejects.toThrow(/one ID string/);
  });

  test('retrieve matches on Id even if AppFolio ignored the filter', async () => {
    const ignoring = fakeFetch(() => page([{ Id: 'other' }, { Id: 'l1', Status: 'Active' }]));
    expect(await testClient(ignoring.fetch).leases.retrieve('l1')).toEqual({ Id: 'l1', Status: 'Active' });
    const wrongOnly = fakeFetch(() => page([{ Id: 'other' }]));
    await expect(testClient(wrongOnly.fetch).leases.retrieve('l1')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('owner_groups retrieve also sends LastUpdatedAtFrom (the endpoint requires it)', async () => {
    const api = fakeFetch(() => page([{ Id: 'g1' }]));
    await testClient(api.fetch).ownerGroups.retrieve('g1');
    expect(api.calls[0]?.url).toContain('filters[LastUpdatedAtFrom]=1970-01-01T00:00:00Z&filters[Id]=g1');
  });

  test('owners.retrieve uses the real single-record GET and unwraps data', async () => {
    const api = fakeFetch(() => json({ data: { Id: 'o1' } }));
    expect(await testClient(api.fetch).owners.retrieve('o1')).toEqual({ Id: 'o1' });
    expect(api.calls[0]?.url).toBe('https://api.appfolio.com/api/v0/owners/o1');
  });

  test('create / update / delete with path args, Dates and idempotency', async () => {
    const api = fakeFetch((call) =>
      call.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : json({ Id: 'x' }, call.method === 'POST' ? 201 : 200),
    );
    const client = testClient(api.fetch);
    await client.bills.create(
      {
        VendorId: 'v',
        PropertyId: 'p',
        InvoiceDate: new Date('2026-04-01T00:00:00Z'),
        DueDate: '2026-05-01',
        TotalAmount: '1.00',
        LineItems: [{ Amount: '1.00' }],
      },
      { idempotencyKey: 'invoice-1' },
    );
    expect(JSON.parse(api.calls[0]?.body as string)).toMatchObject({ InvoiceDate: '2026-04-01' });
    expect(api.calls[0]?.headers.get('idempotency-key')).toBe('invoice-1');
    await client.vendors.notes.update('v1', 'n1', { Body: 'hello' } as never);
    expect(api.calls[1]).toMatchObject({ method: 'PATCH', url: 'https://api.appfolio.com/api/v0/vendors/v1/notes/n1' });
    expect(await client.workOrders.attachments.delete('w1', 'a1')).toBeUndefined();
    expect(api.calls[2]).toMatchObject({
      method: 'DELETE',
      url: 'https://api.appfolio.com/api/v0/work_orders/w1/attachments/a1',
    });
    expect(api.calls[2]?.headers.has('idempotency-key')).toBe(false);
  });

  test('uploads send multipart with a File part', async () => {
    const api = fakeFetch(() => json({ Id: 'att1' }, 201));
    const client = testClient(api.fetch);
    const file = await toFile(new TextEncoder().encode('%PDF-1.7'), 'invoice.pdf');
    expect(file.type).toBe('application/pdf');
    await client.bills.attachments.create('b1', { File: file });
    // Encoded once per call (so retries are byte-identical); the boundary is in the Content-Type.
    const contentType = api.calls[0]?.headers.get('content-type') ?? '';
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    const form = await new Response(api.calls[0]?.body as BodyInit, {
      headers: { 'content-type': contentType },
    }).formData();
    expect((form.get('File') as File).name).toBe('invoice.pdf');
    expect(api.calls[0]?.url).toBe('https://api.appfolio.com/api/v0/bills/b1/attachments');
  });

  test('a retried upload resends the same bytes and boundary with the same Idempotency-Key', async () => {
    const api = fakeFetch((_, i) => (i === 0 ? json({ code: 503, message: 'busy' }, 503) : json({ Id: 'att1' }, 201)));
    const client = testClient(api.fetch, { maxRetries: 1 });
    await client.bills.attachments.create('b1', { File: await toFile(new Uint8Array([1, 2, 3]), 'a.pdf') });
    const [first, second] = api.calls;
    expect(second?.headers.get('idempotency-key')).toBe(first?.headers.get('idempotency-key'));
    expect(second?.headers.get('content-type')).toBe(first?.headers.get('content-type'));
    expect(second?.body).toEqual(first?.body);
  });
});

describe('jobs', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00Z'));
  });

  const result = (ok: boolean, ref: string) => ({
    ReferenceId: ref,
    ResourceId: ok ? `id-${ref}` : null,
    successful: ok,
    errors: ok ? [] : [`bad ${ref}`],
  });

  test('bulk create → Job → wait() resolves with succeeded and failed records', async () => {
    let polls = 0;
    const api = fakeFetch((call) => {
      if (call.method === 'POST') return json({ JobId: 'job-1' }, 202);
      polls++;
      return page([
        polls < 3
          ? { Id: 'job-1', Status: polls === 1 ? 'pending' : 'running', Result: [] }
          : { Id: 'job-1', Status: 'finished', Result: [result(true, 'a'), result(false, 'b')] },
      ]);
    });
    const client = testClient(api.fetch);
    const job = await client.vendors.bulkCreate({ data: [{}, {}] as never });
    expect(job).toBeInstanceOf(Job);
    expect(job.id).toBe('job-1');
    const progress: string[] = [];
    const done = job.wait({ onProgress: (j) => progress.push(String(j.Status)) });
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await done;
    expect(progress).toEqual(['pending', 'running', 'finished']);
    expect(outcome.counts).toEqual({ total: 2, succeeded: 1, failed: 1 });
    expect(outcome.failed[0]).toMatchObject({ error: 'bad b', errors: ['bad b'] });
    expect(api.calls.filter((c) => c.url.includes('/jobs?'))).toHaveLength(3);
  });

  test('concurrent waits are batched into one GET /jobs per tick', async () => {
    const api = fakeFetch((call) => {
      const ids = (new URL(call.url).searchParams.get('filters[Id]') ?? '').split(',');
      return page(ids.map((Id) => ({ Id, Status: 'finished', Result: [result(true, Id)] })));
    });
    const client = testClient(api.fetch);
    const waits = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ].map((id) => client.jobs.wait(id));
    await vi.advanceTimersByTimeAsync(100);
    const results = await Promise.all(waits);
    expect(results.map((r) => r.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ]);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.url).toContain(
      'filters[Id]=00000000-0000-4000-8000-000000000001,00000000-0000-4000-8000-000000000002,00000000-0000-4000-8000-000000000003',
    );
  });

  test('failed → JobFailedError with the duplicates warning; throwOnFailures', async () => {
    const client = testClient(
      fakeFetch(() =>
        page([
          {
            Id: '00000000-0000-4000-8000-00000000000a',
            Status: 'failed',
            ErrorMessage: 'Job failed to complete',
            Result: [],
          },
        ]),
      ).fetch,
    );
    const failed = client.jobs.wait('00000000-0000-4000-8000-00000000000a').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    const error = await failed;
    expect(error).toBeInstanceOf(JobFailedError);
    expect((error as Error).message).toContain('some may exist already');

    const partial = testClient(
      fakeFetch(() =>
        page([{ Id: '00000000-0000-4000-8000-00000000000b', Status: 'finished', Result: [result(false, 'x')] }]),
      ).fetch,
    );
    const strict = partial.jobs
      .wait('00000000-0000-4000-8000-00000000000b', { throwOnFailures: true })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect((await strict) as Error).toBeInstanceOf(JobFailedError);
  });

  test('empty data repeatedly → JobExpiredError; timeout → JobTimeoutError', async () => {
    const client = testClient(fakeFetch(() => page([])).fetch);
    const expired = client.jobs
      .wait('00000000-0000-4000-8000-0000000000ee', { pollInterval: 1000 })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await expired).toBeInstanceOf(JobExpiredError);

    const slow = testClient(
      fakeFetch(() => page([{ Id: '00000000-0000-4000-8000-00000000000c', Status: 'running' }])).fetch,
    );
    const timedOut = slow.jobs
      .wait('00000000-0000-4000-8000-00000000000c', { timeout: 10_000 })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await timedOut).toBeInstanceOf(JobTimeoutError);
    expect(slow._jobPoller().activeJobs).toBe(0);
  });

  test('a transient poll failure (533 maintenance) does not end the wait; a 403 does', async () => {
    let polls = 0;
    const flaky = fakeFetch(() => {
      polls++;
      return polls === 1
        ? json({ code: 533 }, 533, { 'retry-after': '120' })
        : page([{ Id: '00000000-0000-4000-8000-00000000000a', Status: 'finished', Result: [] }]);
    });
    const client = testClient(flaky.fetch, { maxRetries: 0 });
    const done = client.jobs.wait('00000000-0000-4000-8000-00000000000a');
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await done).counts.total).toBe(0);

    const forbidden = testClient(fakeFetch(() => json({ code: 403, message: 'Insufficient permissions' }, 403)).fetch);
    const denied = forbidden.jobs.wait('00000000-0000-4000-8000-00000000000a').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    expect((await denied) as Error).toBeInstanceOf(AppFolio.PermissionDeniedError);
  });

  test('jobs.retrieve returns the raw job record', async () => {
    const client = testClient(fakeFetch(() => page([{ Id: 'j9', Status: 'running' }])).fetch);
    expect(await client.jobs.retrieve('j9')).toEqual({ Id: 'j9', Status: 'running' });
  });
});
