# Bulk writes with jobs

Most bulk endpoints are asynchronous: AppFolio answers `202 { JobId }` and processes records in the background. The
SDK returns a `Job` for these (`bulkCreateAsync`, and most `bulkCreate` / `bulkUpdate` / `bulkPut` methods; check
the return type in `api.md`).

```ts
import { AppFolio } from 'appfolio-sdk';
import { appfolio } from '@/lib/appfolio';

const job = await appfolio.charges.bulkCreateAsync({
  data: charges.map((c) => ({
    ReferenceId: c.id, // your ID: comes back on each result
    OccupancyId: c.occupancyId,
    GlAccountId: c.glAccountId,
    AmountDue: c.amount, // string
    ChargedOn: c.date, // Date or 'YYYY-MM-DD'
  })),
});
await db.saveJobId(job.id); // results are deleted after 7 days

const result = await job.wait({ onProgress: (j) => console.log(j.Status) });
console.log(`${result.counts.succeeded}/${result.counts.total} created`);
for (const failure of result.failed) {
  console.warn(failure.record.ReferenceId, failure.error); // failure.errors has every message
}
```

## Resuming after a restart

```ts
const result = await appfolio.jobs.wait(storedJobId);
```

## Semantics

- Statuses: `new`, `pending`, `running`, then `finished` or `failed`.
- **`finished` doesn't mean every record succeeded.** Read `result.failed` (or pass `throwOnFailures: true`).
  Each `failed[i]` has `record` (AppFolio's result entry, with your `ReferenceId`), `errors` (AppFolio's messages)
  and `error` (`errors` joined with `"; "`). Match results to your input rows by `ReferenceId`, not position, and
  treat an input with no result entry as unknown.
- **Nowhere to persist `job.id`?** At least log it: it's the only way to look the job up again.
- **`failed`** rejects with `JobFailedError`. Rows are saved one at a time, so some may exist already: look them up
  before resubmitting, or you risk duplicates.
- **Polling** is batched: every job waiting on the same credential and database shares one `GET /jobs` request per
  tick (a bad ID is isolated: only its own wait fails), within the
  5 requests / 15 seconds limit. Default interval 3s, timeout 15 minutes (`JobTimeoutError`; the job may still be
  running).
- AppFolio returns nothing for a job ID after 7 days, or for an ID it never issued: `JobExpiredError` after 3 empty
  polls. `jobs.wait()` rejects an ID that isn't a UUID at once (`AppFolioConfigError`).
- Transient errors while polling (rate limits, maintenance) don't end the wait; auth and permission errors do.
