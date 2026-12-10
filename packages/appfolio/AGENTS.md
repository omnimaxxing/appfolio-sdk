# AGENTS.md: using `appfolio-sdk`

You are writing code against the AppFolio Property Manager **Database API v0** through this SDK.
Read this page first. Then use `api.md` (every method), the TSDoc in your editor, and `docs/`.

## Setup (server only)

```ts
// lib/appfolio.ts
import 'server-only'; // Next.js: keeps the client out of browser bundles
import { AppFolio } from 'appfolio-sdk';

// Reads APPFOLIO_CLIENT_ID, APPFOLIO_CLIENT_SECRET, APPFOLIO_DEVELOPER_ID, APPFOLIO_DATABASE_ID.
export const appfolio = new AppFolio();
```

Then, anywhere on the server: `import { appfolio } from '@/lib/appfolio'`. Create **one** client and reuse it.
For another database on the same credential: `appfolio.withDatabase(id)`.

## The five rules

1. **Server only.** The client holds secrets. It throws in a browser.
2. **Names are AppFolio's.** Fields and filters are PascalCase, exactly as AppFolio sends them: `LastUpdatedAt`,
   `PropertyId`, `filters: { LastUpdatedAtFrom }`. Method names are ours: `list`, `retrieve`, `create`, `update`,
   `delete`, `bulkCreate`, `bulkCreateAsync`, … (see `api.md`).
3. **Most lists require a filter.** The types tell you which (hover the `filters` type; `api.md` says "Required";
   some lists, like `leases` and `bankAccounts`, need none). For "everything", use
   `{ LastUpdatedAtFrom: AppFolio.EPOCH }` **plus `IncludeHidden: true`** where the endpoint has it: hidden
   (archived) records are excluded by default. Missing filters fail to compile, and at runtime throw
   `MissingFilterError` before any request.
4. **Iterate lists with `for await`.** `list()` pages automatically:
   ```ts
   for await (const vendor of appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } })) { … }
   ```
   `await appfolio.x.list(…)` gives only the **first page**. `.toArray()` collects everything (it stops with an
   error past 100,000 items; pass `{ limit }` or stream with `for await`), `.first()` gives one item. There is no
   count endpoint: to count records, iterate.
5. **Store job IDs.** `bulkCreateAsync` and most `bulkCreate`/`bulkUpdate`/`bulkPut` methods return a `Job`.
   Save `job.id` before `await job.wait()`; AppFolio deletes job results after 7 days. `finished` doesn't mean every
   record succeeded: read `result.failed`.

## Common tasks

```ts
import { AppFolio, NotFoundError, parseAmountCents, syncCursor, toFile } from 'appfolio-sdk';

// One record by ID (NotFoundError when missing). List-based retrieve() helpers include hidden records.
const vendor = await appfolio.vendors.retrieve(vendorId);

// Changed since a cursor (incremental sync). Save cursor.next only after success.
const cursor = syncCursor(previousCursor); // previousCursor: string | undefined (undefined → full sync)
for await (const wo of appfolio.workOrders.list({ filters: { LastUpdatedAtFrom: cursor.since } })) { await upsert(wo); }
await saveCursor(cursor.next);

// Create a bill. Amounts are strings. A stable idempotencyKey (1–256 printable ASCII chars) makes re-submits
// safe for 24h; `.withResponse()` tells you if AppFolio replayed an earlier result (`idempotentReplayed`).
const { Id } = await appfolio.bills.create(
  { VendorId, PropertyId, InvoiceDate: new Date(), DueDate: '2026-12-31', TotalAmount: '120.00',
    LineItems: [{ GlAccountId, Amount: '120.00', Description: 'Plumbing' }] },
  { idempotencyKey: `invoice-${invoiceNumber}` },
);
await appfolio.bills.attachments.create(Id!, { File: await toFile(pdfBytes, 'invoice.pdf') });

// Bulk via a job
const job = await appfolio.charges.bulkCreateAsync({ data: rows }); // rows need ReferenceId, OccupancyId, GlAccountId, AmountDue, ChargedOn
await saveJobId(job.id);
const result = await job.wait(); // { succeeded, failed: [{ record, error, errors }], counts }

// Money: keep strings; convert with parseAmountCents("1,234.56") → 123456
```

**Dates**: pass a `Date` or a string. A `Date` is sent in UTC, truncated to whole seconds
(`YYYY-MM-DDTHH:mm:ssZ`); date-only fields get the `Date`'s UTC calendar date, so pass `'YYYY-MM-DD'` strings when
the local date matters. `LastUpdatedAtFrom` is **exclusive to the second**: a record whose `LastUpdatedAt` equals the
filter is not returned. Use `syncCursor()` (or subtract a second from the newest `LastUpdatedAt` you saw) and upsert
by `Id`, so re-seeing a record is harmless.

## Rate limits (they're real)

AppFolio allows 8/second, 256/minute and **4,096/hour** per credential. `gl_details` and `jobs` are limited to
5 per 15 seconds. The SDK paces requests and retries 429s for you. The hourly cap (~1.1 requests/second sustained)
is what large syncs hit; when a wait would exceed `maxRetryAfter` (default 60s) you get `RateLimitError` instead of
a hung request. For long-running scripts pass `new AppFolio({ maxRetryAfter: Infinity })`.

## Top gotchas (more in `docs/gotchas.md`)

1. Response fields are all optional **and nullable**: AppFolio omits fields your credential isn't granted and returns
   `null` for many fields its spec doesn't mark nullable. Test with `x == null` or `x ?? fallback`, not `=== undefined`.
2. Hidden records are excluded unless `IncludeHidden: true`; tenants also need `IncludeUnassigned: true`.
3. `glDetails.list` needs `DateFrom`, `DateTo` (≤ 3 months apart) and `PropertyId`. Defaults to Cash basis: pass
   `AccountingBasis: 'Accrual'`. Dates come back `MM/DD/YYYY` (use `parseAppFolioDate`), amounts as `"1,234.56"`.
4. Bills: pass `ApprovalStatus: 'All'` to get every bill. Paying a bill doesn't change its `LastUpdatedAt`.
5. Use `syncCursor().next` (the sync's start time), never the time it ended.
6. Sensitive fields (SSNs, birth dates, bank/tax numbers) are removed from responses unless the client is created
   with `sensitiveFields: 'include'`.
7. Uploads: the multipart field is `File`: `{ File: await toFile(bytes, 'name.pdf') }`. For paths on Node use
   `toFile` from `appfolio-sdk/node`.
8. Webhooks: verify with `appfolio.webhooks.verifyRequest(request)` on the **raw** request, then dedupe on
   `event_id` (or `batch_id` for batched events) and fetch the record by `resource_id`.
9. Assigning users (leads, work orders) needs the right AppFolio role, or you get `422 "User not found."`.
10. Basic Auth stops working on 2027-03-01. Use OAuth (the default).

## Errors

All errors extend `AppFolioError`; each class is also `AppFolio.<Name>`. API errors carry `status`, AppFolio's
`errors`, and a `hint` with the next step.

```ts
// "Find or null": only NotFoundError means "missing". Let everything else propagate.
async function findTenant(id: string) {
  try {
    return await appfolio.tenants.retrieve(id);
  } catch (error) {
    if (error instanceof AppFolio.NotFoundError) return null;
    throw error;
  }
}

// Tolerating a credential without access to an endpoint: the 403 surfaces on the first page.
async function leasesIfAllowed() {
  try {
    const leases = [];
    for await (const lease of appfolio.leases.list()) leases.push(lease);
    return { leases, available: true };
  } catch (error) {
    if (error instanceof AppFolio.PermissionDeniedError) return { leases: [], available: false };
    throw error;
  }
}
```

Error classes are exported from the root too (`import { NotFoundError } from 'appfolio-sdk'`); both forms are the
same class.

Retried automatically, up to `maxRetries` (default 3): network errors and timeouts, 429, 500/502/503/504, 533, and a
409 that carries `Retry-After`. A 429/533 whose `Retry-After` exceeds `maxRetryAfter` (default 60s) fails at once
instead of waiting. One OAuth 401 is retried after a token refresh. Not retried: 400, 403, 404, 422, 701, other 409s.
See `docs/errors.md`.

## Testing

`import { createMockAppFolio } from 'appfolio-sdk/testing'` gives a fake AppFolio: pass `mock.fetch` as the client's
`fetch`. See `docs/recipes/testing-with-mock.md`.

## Where to look next

- `api.md`: every resource and method, with required filters.
- `docs/recipes/`: incremental sync, full backfill, bills with attachments, bulk jobs, webhooks in Next.js, Next.js
  and Convex setup, multiple databases, OAuth migration, testing.
- `docs/gotchas.md`, `docs/errors.md`, `docs/auth.md`, `docs/security.md`.
