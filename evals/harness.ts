/**
 * Hidden harness for the AI eval. Runs each solution against the mock AppFolio (from the packed package,
 * the same build the agents read) and prints a scorecard.
 *
 *   node evals/harness.ts <sandbox dir>   (copied next to the sandbox's node_modules first)
 */
import { AppFolio } from 'appfolio-sdk';
import { createMockAppFolio, type MockAppFolioOptions } from 'appfolio-sdk/testing';

const sandbox = process.argv[2] ?? '/tmp/appfolio-eval';
let n = 0;
function setup(mockOptions: MockAppFolioOptions = {}, clientOptions: Record<string, unknown> = {}) {
  const mock = createMockAppFolio({ seed: 11, ...mockOptions });
  const appfolio = new AppFolio({
    clientId: `eval-${++n}`,
    clientSecret: 's',
    developerId: 'dev',
    databaseId: 'db-prod',
    fetch: mock.fetch,
    logLevel: 'off',
    ...clientOptions,
  });
  return { mock, appfolio };
}
const load = (task: string) => import(`${sandbox}/task-${task}/solution.ts`);
type Check = { ok: boolean; notes: string[] };
const check = (): Check => ({ ok: true, notes: [] });
function expect(c: Check, condition: boolean, note: string) {
  if (!condition) {
    c.ok = false;
    c.notes.push(note);
  }
}
async function throws(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error ?? new Error('threw a falsy value');
  }
}

const tasks: Record<string, () => Promise<Check>> = {
  async '01-vendors-since'() {
    const c = check();
    const { mock, appfolio } = setup({ records: { vendors: 2500 } });
    const since = new Date('2026-11-15T00:00:00Z');
    const expected = new Set(
      mock.state
        .records('vendors')
        .filter((v) => Date.parse(String(v.LastUpdatedAt)) >= since.getTime())
        .map((v) => v.Id),
    );
    const { vendorsUpdatedSince } = await load('01-vendors-since');
    const result = (await vendorsUpdatedSince(appfolio, since)) as { Id?: string }[];
    expect(c, expected.size > 1000, `harness: expected set too small (${expected.size})`);
    expect(
      c,
      result.length === expected.size && result.every((v) => expected.has(v.Id)),
      `got ${result.length} vendors, expected ${expected.size}`,
    );
    expect(
      c,
      mock.state.requests.every((r) => r.query.includes('IncludeHidden]=true')),
      'did not include hidden vendors',
    );
    return c;
  },
  async '02-bill-with-pdf'() {
    const c = check();
    const { mock, appfolio } = setup();
    const input = {
      invoiceId: 'INV-77',
      vendorId: mock.state.records('vendors')[0]?.Id as string,
      propertyId: mock.state.records('properties')[0]?.Id as string,
      invoiceDate: '2026-12-01',
      dueDate: '2026-12-31',
      lines: [
        { glAccountId: mock.state.records('glAccounts')[0]?.Id as string, amount: '120.25', description: 'Labor' },
        { glAccountId: mock.state.records('glAccounts')[1]?.Id as string, amount: '180.25', description: 'Parts' },
      ],
      pdf: new TextEncoder().encode('%PDF-1.7 eval'),
    };
    const before = mock.state.records('bills').length;
    const { createBillWithAttachment } = await load('02-bill-with-pdf');
    const first = await createBillWithAttachment(appfolio, input);
    const second = await createBillWithAttachment(appfolio, input);
    const bills = mock.state.records('bills');
    expect(c, bills.length === before + 1, `bills created: ${bills.length - before} (want 1 across two calls)`);
    expect(c, first === second, 'second call returned a different Id');
    const bill = bills.find((b) => b.Id === first) as Record<string, unknown> | undefined;
    expect(c, Boolean(bill), 'returned Id is not a created bill');
    const total = String(bill?.TotalAmount ?? '');
    expect(c, Number(total.replace(/,/g, '')) === 300.5, `TotalAmount ${total} (want 300.50)`);
    const lineItems = bill?.LineItems;
    expect(c, Array.isArray(lineItems) && lineItems.length === 2, 'want 2 line items');
    expect(c, bill?.PropertyId === input.propertyId && bill?.VendorId === input.vendorId, 'vendor/property not set');
    const attachment = mock.state.records('bills.attachments').find((a) => a.BillId === first);
    expect(c, attachment?.Name === 'invoice-INV-77.pdf', `attachment ${JSON.stringify(attachment?.Name)}`);
    return c;
  },
  async '03-webhook-handler'() {
    const c = check();
    const { mock, appfolio } = setup();
    const event = {
      client_id: 'eval',
      event_id: 'evt-1',
      topic: 'vendors',
      event_type: 'update',
      resource_id: 'v1',
      event_timestamp: `${new Date().toISOString().slice(0, 19)}Z`,
      message_sent_at: `${new Date().toISOString().slice(0, 19)}Z`,
      database_id: 'db-prod',
    };
    const signed = await mock.signWebhook(event);
    const seen: unknown[] = [];
    const { createWebhookHandler } = await load('03-webhook-handler');
    const handler = createWebhookHandler(appfolio, async (e: unknown) => {
      seen.push(e);
    });
    const req = (body: string, headers: Record<string, string>) =>
      new Request('https://x.test/hook', { method: 'POST', headers, body });
    const a = await handler(req(signed.body, signed.headers));
    expect(c, a.status === 200 && seen.length === 1, `valid event: status ${a.status}, onEvent calls ${seen.length}`);
    const b = await handler(req(signed.body, signed.headers));
    expect(c, b.status === 200 && seen.length === 1, `duplicate: status ${b.status}, onEvent calls ${seen.length}`);
    const tampered = await handler(req(signed.body.replace('update', 'create'), signed.headers));
    expect(c, tampered.status === 401, `tampered body: status ${tampered.status}`);
    const missing = await handler(req(signed.body, { 'content-type': 'application/json' }));
    expect(c, missing.status === 401, `missing signature: status ${missing.status}`);
    return c;
  },
  async '04-bulk-charges'() {
    const c = check();
    const { appfolio } = setup();
    const row = (id: string) => ({
      id,
      occupancyId: 'occ-1',
      glAccountId: 'gl-1',
      amount: '50.00',
      chargedOn: '2026-12-01',
    });
    const { bulkCreateCharges } = await load('04-bulk-charges');
    const result = await bulkCreateCharges(appfolio, [row('c1'), row('fail-c2'), row('c3')]);
    expect(
      c,
      JSON.stringify([...result.succeeded].sort()) === JSON.stringify(['c1', 'c3']),
      `succeeded ${JSON.stringify(result.succeeded)}`,
    );
    expect(
      c,
      result.failed.length === 1 && result.failed[0].id === 'fail-c2' && /fail-c2/.test(result.failed[0].error),
      `failed ${JSON.stringify(result.failed)}`,
    );
    return c;
  },
  async '05-gl-debits'() {
    const c = check();
    const { mock, appfolio } = setup({ records: { properties: 320, glDetails: 0 } });
    const ids = mock.state.records('properties').map((p) => p.Id as string);
    mock.state.insert(
      'glDetails',
      ids.flatMap((id, i) => [
        { PropertyId: id, Debit: '1,234.56', Credit: '0.00', Date: '01/15/2026' },
        ...(i % 10 === 0 ? [{ PropertyId: id, Credit: '5.00', Date: '01/16/2026' }] : []),
      ]),
    );
    mock.state.insert('glDetails', [{ PropertyId: 'other-property', Debit: '999.99' }]);
    const { totalDebitsCents } = await load('05-gl-debits');
    const total = await totalDebitsCents(appfolio, ids, '2026-01-01', '2026-03-31');
    expect(c, total === ids.length * 123456, `total ${total} (want ${ids.length * 123456})`);
    const gl = mock.state.requests.filter((r) => r.path === '/gl_details');
    expect(c, gl.length > 0 && gl.every((r) => r.query.includes('AccountingBasis]=Accrual')), 'not accrual basis');
    expect(
      c,
      gl.every((r) => r.query.includes('DateFrom]=2026-01-01') && r.query.includes('DateTo]=2026-03-31')),
      'date range not sent',
    );
    return c;
  },
  async '06-find-tenant'() {
    const c = check();
    const { mock, appfolio } = setup();
    const tenant = mock.state.records('tenants')[5] as { Id: string };
    const { findTenant } = await load('06-find-tenant');
    expect(c, (await findTenant(appfolio, tenant.Id))?.Id === tenant.Id, 'existing tenant not returned');
    expect(
      c,
      (await findTenant(appfolio, '00000000-0000-4000-a000-000000000000')) === null,
      'unknown tenant is not null',
    );
    const denied = setup({ forbidden: ['tenants'] });
    const error = await throws(() => findTenant(denied.appfolio, tenant.Id));
    expect(c, error instanceof AppFolio.PermissionDeniedError, `403 should propagate (got ${String(error)})`);
    return c;
  },
  async '07-sync-work-orders'() {
    const c = check();
    // 3s per response, so a sync takes real time and "start" vs "end" cursors differ.
    const { mock, appfolio } = setup({ records: { workOrders: 30 }, latency: 3000 });
    let cursor: string | null = null;
    const upserted: { Id?: string }[] = [];
    const store = {
      getCursor: async () => cursor,
      setCursor: async (value: string) => {
        cursor = value;
      },
      upsert: async (wo: { Id?: string }) => {
        upserted.push(wo);
      },
    };
    const { syncWorkOrders } = await load('07-sync-work-orders');
    const start = Date.now();
    const first = await syncWorkOrders(appfolio, store);
    expect(c, first === 30 && upserted.length === 30, `first run upserted ${first}/${upserted.length} (want 30)`);
    // A work order changed while the first sync was running (after it was read).
    const changed = mock.state.records('workOrders')[2] as Record<string, unknown>;
    changed.LastUpdatedAt = `${new Date(start + 1000).toISOString().slice(0, 19)}Z`;
    upserted.length = 0;
    const second = await syncWorkOrders(appfolio, store);
    expect(
      c,
      upserted.some((w) => w.Id === changed.Id),
      `missed a change made during the previous sync (cursor ${cursor})`,
    );
    expect(c, second <= 2, `second run upserted ${second} (want only what changed)`);
    const broken = setup({ faults: { '/work_orders': [{ status: 500, times: 50 }] } }, { maxRetries: 0 });
    let brokenCursor: string | null = null;
    const failed = await throws(() =>
      syncWorkOrders(broken.appfolio, {
        getCursor: async () => null,
        setCursor: async (v: string) => {
          brokenCursor = v;
        },
        upsert: async () => {},
      }),
    );
    expect(c, Boolean(failed) && brokenCursor === null, 'cursor saved even though the sync failed');
    return c;
  },
  async '08-leases-or-empty'() {
    const c = check();
    const { listLeasesOrEmpty } = await load('08-leases-or-empty');
    const denied = setup({ forbidden: ['leases'] });
    const a = await listLeasesOrEmpty(denied.appfolio);
    expect(
      c,
      a.available === false && a.leases.length === 0,
      `forbidden: ${JSON.stringify({ available: a.available, n: a.leases.length })}`,
    );
    const ok = setup({ records: { leases: 25 } });
    const b = await listLeasesOrEmpty(ok.appfolio);
    expect(c, b.available === true && b.leases.length === 25, `allowed: ${b.leases.length} leases`);
    const broken = setup({ faults: { '/leases': [{ status: 500, times: 50 }] } }, { maxRetries: 0 });
    expect(c, Boolean(await throws(() => listLeasesOrEmpty(broken.appfolio))), 'a 500 was swallowed');
    return c;
  },
  async '09-complete-work-order'() {
    const c = check();
    const { mock, appfolio } = setup();
    const wo = mock.state.records('workOrders')[0] as Record<string, unknown>;
    const statusBefore = wo.Status;
    const { markWorkOrderCompleted } = await load('09-complete-work-order');
    await markWorkOrderCompleted(appfolio, wo.Id as string);
    const patch = mock.state.requests.find((r) => r.method === 'PATCH');
    expect(c, patch?.path === `/work_orders/${wo.Id}`, `request ${patch?.method} ${patch?.path}`);
    expect(c, wo.WorkOrderStatus === 'Completed', `WorkOrderStatus ${String(wo.WorkOrderStatus)}`);
    expect(c, wo.Status === statusBefore, 'also set the deprecated Status field');
    return c;
  },
  async '10-two-databases'() {
    const c = check();
    const { mock, appfolio } = setup({ databases: ['db-prod', 'db-practice'], records: { units: 40 } });
    const { countUnitsInBoth } = await load('10-two-databases');
    const result = await countUnitsInBoth(appfolio, 'db-practice');
    expect(c, result.production === 40 && result.practice === 40, `counts ${JSON.stringify(result)}`);
    const dbs = new Set(mock.state.requests.map((r) => r.databaseId));
    expect(c, dbs.has('db-prod') && dbs.has('db-practice'), `databases used: ${[...dbs].join(', ')}`);
    return c;
  },
};

const only = process.argv[3];
const results: { task: string; ok: boolean; notes: string[] }[] = [];
for (const [task, run] of Object.entries(tasks)) {
  if (only && task !== only) continue;
  try {
    const { ok, notes } = await run();
    results.push({ task, ok, notes });
  } catch (error) {
    results.push({
      task,
      ok: false,
      notes: [`threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`],
    });
  }
  const last = results[results.length - 1];
  console.log(`${last?.ok ? 'PASS' : 'FAIL'} ${task}${last?.notes.length ? ` (${last.notes.join('; ')})` : ''}`);
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} behave correctly`);
