# Testing with the mock AppFolio

`appfolio-sdk/testing` provides a fake AppFolio: a `fetch` you hand to the client. It serves synthetic records and
behaves like the real API (required filters, paging, rate limits, idempotency, jobs, errors).

```ts
import { AppFolio } from 'appfolio-sdk';
import { createMockAppFolio } from 'appfolio-sdk/testing';
import { expect, test } from 'vitest';

test('syncs vendors', async () => {
  const mock = createMockAppFolio({ seed: 1, records: { vendors: 40 } });
  const appfolio = new AppFolio({
    clientId: 'test', clientSecret: 'test', developerId: 'dev', databaseId: 'db',
    fetch: mock.fetch,
    logLevel: 'off',
  });

  await syncVendors(appfolio, db);

  expect(db.vendors).toHaveLength(40);
  expect(mock.state.rateLimited).toBe(0); // stayed within AppFolio's limits
});
```

## Controls

```ts
mock.state.records('vendors');                 // generated on first use; mutate freely
mock.state.insert('glDetails', [{ PropertyId, Debit: '1,000.00' }]);
mock.state.requests;                           // every request: method, path, query, status, idempotencyKey, …

createMockAppFolio({
  faults: { '/vendors': [{ status: 429, retryAfter: 2, times: 3 }], createBill: [{ network: true }] },
  forbidden: ['leases'],                       // 403 like a credential without that scope
  databases: ['db-prod', 'db-practice'],       // other database IDs answer 401
  latency: [5, 20],
});
mock.maintenance(30); mock.endMaintenance();   // 533 with Retry-After
mock.disableIntegration();                     // 701
mock.expireTokens();                           // next request gets 401 → the client refreshes
mock.failJob(jobId); mock.expireJob(jobId);    // async job outcomes
const { body, headers } = await mock.signWebhook(event); // the mock also serves the matching JWKS
```

Async jobs finish after two polls; records whose `ReferenceId` starts with `fail` fail.

## Fake timers

Rate-limit waits, retries and job polling use `setTimeout` and `Date`, so Vitest fake timers drive them:

```ts
vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const done = job.wait();
await vi.advanceTimersByTimeAsync(10_000);
await done;
```

## Limits of the mock

Synthetic data only. `LastUpdatedAtFrom` is applied (exclusive to the second, like AppFolio); other date-range
filters are accepted but not applied; equality and ID filters are, and ID filters must be UUIDs (422 otherwise, like
AppFolio). It reflects AppFolio's documented and observed behavior: confirm edge cases against the practice database.

Each mock has its own `fetch`, so clients built on different mocks never share tokens or rate-limit state, even with
the same `clientId`.
