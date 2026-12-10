# Incremental sync

Keep a local copy of an AppFolio resource up to date by fetching only what changed since last time.

```ts
import { AppFolio, syncCursor } from 'appfolio-sdk';
import { appfolio } from '@/lib/appfolio';

export async function syncVendors(db: Db) {
  // First run: no cursor → AppFolio.EPOCH (a full import). Later runs: the saved cursor.
  const cursor = syncCursor(await db.getCursor('vendors'));

  for await (const vendor of appfolio.vendors.list({
    filters: { LastUpdatedAtFrom: cursor.since, IncludeHidden: true },
  })) {
    await db.upsertVendor(vendor); // upsert by vendor.Id
  }

  // Save only after the whole loop succeeded. `next` is the time this sync *started*.
  await db.setCursor('vendors', cursor.next);
}
```

## Why it's written this way

- **`LastUpdatedAtFrom` at the epoch** satisfies AppFolio's "must include a filter" rule and returns everything.
- **The cursor is the start time**, minus a 60-second overlap. Records changed while the sync was running are picked up next
  time; the overlap is harmless because you upsert by `Id`.
- **`IncludeHidden: true`**: hidden (archived) records are excluded by default on vendors, properties, units, owners,
  tenants, bills, corporate entities and inventories. Tenants also need `IncludeUnassigned: true`.
- **Pagination is automatic.** `for await` follows `next_page_path` exactly as AppFolio sends it.
- **Rate limits are handled.** Big first imports are bounded by the 4,096 requests/hour cap; in a long-running job
  create the client with `maxRetryAfter: Infinity` so it waits instead of throwing `RateLimitError`.

## Caveats

- A changed `LastUpdatedAt` doesn't mean a field you care about changed.
- Bill payments (paid, voided) leave a **bill's** `LastUpdatedAt` unchanged. Re-fetch open bills by `Id`
  (`appfolio.bills.list({ filters: { Id: openBillIds } })`; long ID lists are split automatically).
- A few endpoints use a different "since" filter: `rentalApplications` (`SubmittedAtFrom`), `payables`
  (`CreatedAt`), attachment lists (`CreatedAtFrom`). `api.md` lists each endpoint's required filters.
- `LastUpdatedAtFrom` is **exclusive to the second** (a record whose `LastUpdatedAt` equals the filter is not
  returned), so don't use the newest `LastUpdatedAt` you saw as the next cursor: records updated later in that same
  second would be skipped.
- The cursor comes from **your** clock, with a 60-second overlap. A clock running *ahead* of AppFolio's by more than
  the overlap loses records updated early in a sync; if that's possible, widen it:
  `syncCursor(previous, new Date(), { overlapSeconds: 300 })`.
- Deletions don't appear in an incremental list. Use webhooks (`destroy` events) or a periodic full reconcile.
