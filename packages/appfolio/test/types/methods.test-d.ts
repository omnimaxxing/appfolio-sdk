import {
  type APIPromise,
  AppFolio,
  type Bill,
  type BillCreateResponse,
  type GlDetail,
  type Job,
  type JobResult,
  type Page,
  type PagePromise,
  type Vendor,
} from 'appfolio-sdk';
import { expectTypeOf } from 'vitest';

declare const appfolio: AppFolio;

// list → PagePromise<Item>; awaiting gives a Page; iterating gives items.
expectTypeOf(appfolio.bills.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } })).toEqualTypeOf<
  PagePromise<Bill>
>();
expectTypeOf<Awaited<PagePromise<Bill>>>().toEqualTypeOf<Page<Bill>>();
async function iterate() {
  for await (const row of appfolio.glDetails.list({
    filters: { DateFrom: '2026-01-01', DateTo: '2026-03-31', PropertyId: ['p'] },
  })) {
    expectTypeOf(row).toEqualTypeOf<GlDetail>();
  }
  const first = await appfolio.vendors.list({ filters: { Id: 'v' } }).first();
  expectTypeOf(first).toEqualTypeOf<Vendor | undefined>();
}

// retrieve → APIPromise<Item>
expectTypeOf(appfolio.vendors.retrieve('v1')).toEqualTypeOf<APIPromise<Vendor>>();
expectTypeOf(appfolio.owners.retrieve('o1')).resolves.toHaveProperty('Id');

// writes
expectTypeOf(appfolio.bills.create).returns.toEqualTypeOf<APIPromise<BillCreateResponse>>();
expectTypeOf<Awaited<ReturnType<AppFolio['workOrders']['attachments']['delete']>>>().toEqualTypeOf<void>();
expectTypeOf(appfolio.charges.bulkCreateAsync({ data: [] })).toEqualTypeOf<APIPromise<Job>>();
expectTypeOf<Awaited<ReturnType<Job['wait']>>>().toEqualTypeOf<JobResult>();
expectTypeOf(appfolio.jobs.wait('j')).toEqualTypeOf<Promise<JobResult>>();

// withResponse metadata
expectTypeOf(appfolio.bills.create({} as never).withResponse()).resolves.toHaveProperty('idempotentReplayed');

// The AppFolio namespace carries every type, including nested namespaces.
expectTypeOf<AppFolio.Bill>().toEqualTypeOf<Bill>();
expectTypeOf<AppFolio.Bill.LineItem>().toEqualTypeOf<Bill.LineItem>();

// Error classes narrow with instanceof, from the namespace-like statics too.
function handle(error: unknown) {
  if (error instanceof AppFolio.PermissionDeniedError) {
    expectTypeOf(error.hint).toEqualTypeOf<string | undefined>();
    expectTypeOf(error.status).toEqualTypeOf<number>();
  }
  if (error instanceof AppFolio.RateLimitError) expectTypeOf(error.retryAfter).toEqualTypeOf<number | undefined>();
  if (error instanceof AppFolio.MissingFilterError) expectTypeOf(error.acceptedGroups).toEqualTypeOf<string[][]>();
}

// Derived clients keep the full type.
expectTypeOf(appfolio.withDatabase('practice')).toEqualTypeOf<AppFolio>();
expectTypeOf(appfolio.withOptions({ maxRetries: 0 }).bills).toEqualTypeOf<AppFolio['bills']>();

// @ts-expect-error vendors.list needs filters
appfolio.vendors.list();
// @ts-expect-error retrieve takes one ID string
appfolio.vendors.retrieve(['a', 'b']);
// @ts-expect-error updates need the record ID
appfolio.bills.update({ LineItems: [] });

export { handle, iterate };
