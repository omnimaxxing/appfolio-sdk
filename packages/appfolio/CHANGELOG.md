# Changelog

## 0.1.1 (2026-12-11)

- Webhooks: fetching AppFolio's signing keys now gives up after 10 seconds (new `keyFetchTimeoutSeconds` option)
  with an `APIConnectionError`, so a hung key endpoint can't hang a webhook handler. An unreadable key response is
  an `APIConnectionError` too.
- package.json: the `appfolio-sdk` command's path is in npm's normalized form.

## 0.1.0 (2026-12-11)

First version, generated from AppFolio's Database API spec snapshot **2026-12-09**.

- All 169 operations as typed methods under 38 resources, with TSDoc on every method and field.
- OAuth 2.0 client credentials (default) and Basic Auth (deprecated; stops working 2027-03-01).
- Rate limiting modelled on AppFolio's fixed windows, retries, idempotency keys, pagination, ID chunking, async jobs,
  PATCH serialization, sensitive-field stripping, optional strict response validation.
- Webhook signature verification (WebCrypto).
- Mock AppFolio for tests, `appfolio-sdk` CLI, Claude skill, AGENTS.md, api.md, recipes.
- Corrections to the spec, each with evidence (see `docs/gotchas.md`): gl_details requires `PropertyId`, pages at
  1,500 and returns `MM/DD/YYYY` dates and comma amounts; `/payables` requires `CreatedAt`; bulk bodies require
  `data`; `POST /bills` also returns `Number`; uploads use a binary `File` part.
- Verified read-only against a production database (2026-12-09): every observed list uses the `{ data,
  next_page_path }` envelope; default page size 1,000; `LastUpdatedAtFrom` is exclusive to the second; gl_details
  date bounds are inclusive; error bodies are `{ code, message }` (401 is plain text); no rate-limit headers.
- Response types follow what the API returns: every field is optional **and nullable**; decimal strings where the
  spec says number (`Tenant.CurrentRent`, `RecurringCharge.Amount`, …); date-only fields; fields the spec omits
  (`Bill.Reference`, payable `PayerName`).
- `syncCursor()` overlaps 60 seconds (configurable with `overlapSeconds`).
- `appfolio-sdk/schemas/*`: a JSON Schema file per response type.
- Not yet verified against the live API: writes (multipart upload format, idempotency replay, async jobs), lease
  endpoints, webhook signing input (follows AppFolio's example code).
