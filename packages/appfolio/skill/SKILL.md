---
name: appfolio-sdk
description: Read or write AppFolio Property Manager data from TypeScript with the appfolio-sdk SDK. Use when code needs AppFolio vendors, bills, tenants, units, properties, GL details, work orders, leases, charges, jobs or webhooks, or when syncing AppFolio data into a database.
---

# Using appfolio-sdk

The SDK is installed at `node_modules/appfolio-sdk`. Before writing code, read:

1. `node_modules/appfolio-sdk/AGENTS.md`: setup, the five rules, gotchas, error handling.
2. `node_modules/appfolio-sdk/api.md`: every method, its required filters and return type.
3. The relevant recipe in `node_modules/appfolio-sdk/docs/recipes/`.

## Patterns to follow

- **One client, server only**: `lib/appfolio.ts` with `import 'server-only'` and `export const appfolio = new AppFolio()`.
- **Lists**: `for await (const x of appfolio.<resource>.list({ filters: { … } }))`. Check the required filters in
  `api.md`; `{ LastUpdatedAtFrom: AppFolio.EPOCH }` means "everything".
- **Incremental sync**: `const cursor = syncCursor(saved)`; list with `LastUpdatedAtFrom: cursor.since`; save
  `cursor.next` only after the loop succeeds. Upsert by `Id`.
- **One record**: `appfolio.<resource>.retrieve(id)`; catch `AppFolio.NotFoundError`.
- **Creates**: pass `{ idempotencyKey }` derived from your own record ID so re-submits within 24h can't duplicate.
  Not for updates: keys are scoped per path for 24h, so a second update to the same record with the same key is
  rejected (different body) or replayed without running (same body). Retries of one call reuse a key automatically.
- **Bulk**: async methods return a `Job`; store `job.id`, then `await job.wait()` and report `result.failed`.
- **Webhooks**: `await appfolio.webhooks.verifyRequest(request)` in a route handler; dedupe on `event_id`/`batch_id`;
  re-fetch the resource by `resource_id`.
- **Money**: amounts are strings; use `parseAmountCents()` for arithmetic.
- **Tests**: `createMockAppFolio()` from `appfolio-sdk/testing`; pass `mock.fetch` to the client.

## Don't

- Don't rename fields or filters to camelCase: they're AppFolio's PascalCase names.
- Don't `await` a `list()` call and treat it as the full result (that's only the first page).
- Don't import the client into client components or browser code.
- Don't log responses containing tenant data; never log tokens or secrets.
- Don't write to a production database while experimenting: use `appfolio.withDatabase(practiceDatabaseId)`.
