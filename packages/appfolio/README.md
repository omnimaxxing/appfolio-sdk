# appfolio-sdk

A typed, AI-legible TypeScript SDK for the **AppFolio Property Manager Database API v0**. One client, then
`appfolio.` and autocomplete everywhere.

> **Unofficial.** Not affiliated with, endorsed by, or supported by AppFolio, Inc. "AppFolio" is their trademark. You
> need your own AppFolio API credentials; this package contains no AppFolio documentation, and its descriptions are
> written independently from the API's structure and observed behavior.

```ts
import 'server-only';
import { AppFolio } from 'appfolio-sdk';

export const appfolio = new AppFolio(); // reads APPFOLIO_* env vars

for await (const bill of appfolio.bills.list({
  filters: { LastUpdatedAtFrom: AppFolio.EPOCH, IncludeHidden: true, ApprovalStatus: 'All' }, // every bill
})) {
  // auto-paging, rate limited, retried, typed
}

const vendor = await appfolio.vendors.retrieve(vendorId); // NotFoundError if missing
const { Id } = await appfolio.bills.create(body, { idempotencyKey: `invoice-${invoice.id}` });
const job = await appfolio.charges.bulkCreateAsync({ data: rows });
const { succeeded, failed } = await job.wait();
```

## Features

- **All 169 operations** of the AppFolio spec as typed methods under resource namespaces, with TSDoc and examples on
  every method and field. Field and filter names are AppFolio's own.
- **Required filters enforced at compile time** (and at runtime, before any request).
- **OAuth by default**, Basic Auth until its 2027-03-01 sunset.
- **Rate limits modelled on AppFolio's** fixed windows (8/s, 256/min, 4,096/h; 5/15s for gl_details and jobs), with a
  global pause on 429 and fail-fast beyond `maxRetryAfter`.
- **Retries** for network errors, 429, 5xx and 533 maintenance; **idempotency keys** on every write.
- **Pagination** with `for await`, automatic splitting of long ID lists, async **jobs** with batched polling.
- **Webhook verification** with WebCrypto (Node and Edge).
- **Sensitive fields stripped** from responses by default.
- **A mock AppFolio** for your tests (`appfolio-sdk/testing`) and a CLI (`appfolio-sdk doctor`).
- Zero runtime dependencies. ESM. Node ≥ 20, Next.js (Node and Edge), Bun, Deno, Convex actions.

## Install

```sh
pnpm add appfolio-sdk
```

Before publication, link it from a sibling checkout: `pnpm add appfolio-sdk@link:../appfolio-sdk/packages/appfolio`
(picks up rebuilds instantly; run `pnpm --filter appfolio-sdk exec tsc -p tsconfig.build.json --watch` in the SDK)
or `file:` (a copy; reinstall after changes).

## Docs

- [AGENTS.md](AGENTS.md): start here (humans too)
- [api.md](api.md): every resource and method
- [docs/recipes/](docs/recipes): incremental sync, backfill, bills with attachments, bulk jobs, webhooks, Next.js,
  Convex, multiple databases, OAuth migration, testing
- [docs/gotchas.md](docs/gotchas.md), [docs/errors.md](docs/errors.md), [docs/auth.md](docs/auth.md),
  [docs/security.md](docs/security.md), [docs/naming-map.md](docs/naming-map.md)

## Exports

| Import | What |
|---|---|
| `appfolio-sdk` | `AppFolio`, every type, errors, utilities, `toFile`, webhook types |
| `appfolio-sdk/webhooks` | `createWebhookVerifier` (no API credentials needed) |
| `appfolio-sdk/testing` | `createMockAppFolio`, webhook test signing |
| `appfolio-sdk/node` | `toFile(path)` (Node only) |
| `appfolio-sdk/utils` | `parseAmountCents`, `parseAppFolioDate`, `syncCursor`, … |

## CLI

```sh
pnpm appfolio-sdk doctor        # which endpoints your credential can reach
pnpm appfolio-sdk whoami        # who you're authenticated as (no secrets)
pnpm appfolio-sdk skill install # install the Claude skill into ./.claude/skills
```
