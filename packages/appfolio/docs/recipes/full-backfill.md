# Full backfill

Import everything once, for example into a warehouse, without tripping AppFolio's rate limits.

```ts
import { AppFolio } from 'appfolio-sdk';

// A long-running script: wait through rate-limit pauses instead of failing fast.
const appfolio = new AppFolio({ maxRetryAfter: Number.POSITIVE_INFINITY, logLevel: 'info' });

const properties = await appfolio.properties
  .list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH, IncludeHidden: true } })
  .toArray();
await db.insertProperties(properties);

// GL details: PropertyId is required, DateFrom/DateTo at most 3 months apart.
const propertyIds = properties.map((p) => p.Id!).filter(Boolean);
for (const [from, to] of quarters('2023-01-01', '2026-12-31')) {
  for await (const row of appfolio.glDetails.list({
    filters: { PropertyId: propertyIds, DateFrom: from, DateTo: to, AccountingBasis: 'Accrual' },
  })) {
    await db.insertGlRow(row);
  }
}
```

## What the SDK does for you

- **Splits long ID lists.** More than 300 IDs (AppFolio's URL limit is ~350) become several requests; the results
  stream in order.
- **Runs gl_details one request at a time** at most 5 per 15 seconds: it throttles much harder than documented.
- **Pages at AppFolio's size** (1,000 rows; 1,500 for gl_details, which rejects a custom page size).
- **Pauses everything on a 429** and resumes after `Retry-After`.

## Budget

Plan on ~4,000 requests per hour per credential. Check progress with `appfolio.rateLimit.status()`.
`toArray()` stops at 100,000 items to protect memory: stream with `for await` for anything bigger.

## Caveats

- gl_details returns nothing for archived properties, even by ID: that history isn't available via this API.
- gl_details dates are `MM/DD/YYYY` (`parseAppFolioDate`) and amounts like `"1,234.56"` (`parseAmountCents`).
- Field sets depend on your credential's scopes: absent fields are absent, not empty.
