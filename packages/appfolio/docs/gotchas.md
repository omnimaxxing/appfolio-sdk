# AppFolio Database API gotchas

Things the AppFolio Database API v0 does that the OpenAPI spec doesn't tell you, or gets wrong.
Each entry says what happens, what the SDK does about it, and the evidence (source + date).

Evidence keys:

- **spec**: AppFolio's OpenAPI spec, `info.description` or endpoint text (snapshot 2026-12-09).
- **changelog**: AppFolio's Database API changelog, with the entry date.
- **live 2026-08-27**: verified against the live API with Basic credentials, in earlier internal testing.
- **prod**: observed in production code that has run against the live API for months.
- **unverified**: inferred; to be checked in the live verification phase.

---

## Authentication

### 1. Basic Auth stops working on 2027-03-01
Its successor is OAuth 2.0 with the client-credentials grant. A Basic credential is tied to one database; an OAuth credential can be granted several, so every request names its database in the `X-AppFolio-Database-ID` header.
**SDK:** OAuth is the default. `auth: 'basic'` warns once with the days remaining. *(spec)*

### 2. OAuth tokens live 300 seconds, "subject to change"
**SDK:** always uses the returned `expires_in`, refreshes when less than `min(60s, 20% of expires_in)` remains, and shares one in-flight refresh between concurrent callers. *(spec)*

### 3. 401 bodies are plain text, not JSON
`HTTP Basic: Access denied.` or `HTTP Token: Access denied.`
**SDK:** parses both. On an OAuth 401 it refreshes the token and retries once. *(spec)*

### 4. 701 Invalid Credential means the customer disabled your integration
Not retryable. **SDK:** `IntegrationDisabledError`. *(spec)*

### 5. OAuth permissions are per scope and per field, and new credentials start with nothing
Developer Space lists **scopes by resource category**, not by endpoint: one "Notes" scope covers every notes
endpoint, "Photos" covers property and unit photos, "Marketing Photos" covers marketing photos, and attachments have
a scope per parent ("Owner Attachments", "Work Order Attachments", …). Inside a scope, each field is disabled, read,
read + update, or read + update + create, and a checkbox grants full access at once. Fields you can't read are
omitted from responses; endpoints you can't use answer 403. **SDK:** every response field is optional;
`appfolio-sdk doctor` reports 403s per endpoint. *(Developer Space, observed 2026-12-09)*

## Rate limits

### 6. Limits are fixed clock-aligned windows per credential: 8/second, 256/minute, 4,096/hour
They reset at the top of each second, minute and hour, not on a rolling basis. A 429 carries `Retry-After` in seconds: 1 for the per-second window, and up to ~3,600 when the hourly window is exhausted.
**SDK:** fixed-window limiter with headroom (7/250/4,000 by default), shared by every client using the same credential in the process, whatever `fetch` it passes (each mock is its own server). A 429 pauses *all* queued requests, not just the one that failed. Waits longer than `maxRetryAfter` (default 60s) fail fast with `RateLimitError`. *(spec; live 2026-08-27)*

### 7. The hourly cap is the real constraint
4,096/hour is about 1.1 requests/second sustained. A cold sync of a large database can take hours.
**SDK:** documented in `list()` TSDoc; long-running scripts set `maxRetryAfter: Infinity`. *(spec; live 2026-08-27)*

### 8. `/gl_details` and `/jobs`: 5 requests per 15 seconds
**SDK:** separate sliding window for each class on top of the global limits. *(spec)*

### 9. AppFolio can also throttle a whole database
From 2026-11-04, a database under heavy load makes every endpoint answer `429` with `Retry-After`, where it used to answer 500 or 422. So a 429 doesn't always mean your own credential went over its limits.
**SDK:** handled like any 429 (global pause, then retry). *(changelog 2026-11-04)*

### 10. `/gl_details` does not parallelize
Six concurrent requests produced 64 × 429 in 90 seconds, with 11–15s `Retry-After` each, and finished *less* work than running serially.
**SDK:** concurrency 1 for `glDetails`. *(live 2026-08-27)*

## Filters and URLs

### 11. Required filters are written in prose, not in the schema
Most list endpoints need `Id` or `LastUpdatedAtFrom` (some need others), but only their prose says so: no filter is marked `required` in the schema.
**SDK:** required filters are encoded in the types (missing ones fail to compile) and checked at runtime (`MissingFilterError`). *(spec; live 2026-08-27)*

### 12. The full-sync idiom is `LastUpdatedAtFrom=1970-01-01T00:00:00Z`
That satisfies the required-filter rule while returning every row. After the first import, use the time your last successful sync *started*.
**SDK:** `AppFolio.EPOCH`; `syncCursor` recipe. *(spec; live 2026-08-27)*

### 13. Bill payments leave `LastUpdatedAt` alone
It also fires no webhook. An incremental sync on `LastUpdatedAtFrom` misses payment status changes (`PaidStatus`, `Balance`) unless something else on the bill changed. Re-fetch open bills by `Id` to refresh payment status. *(spec, `Bill.Balance` description, 2026-12-09)*

### 14. Some endpoints use a different "since" filter
`/rental_applications` → `SubmittedAtFrom`; `/payables` → `CreatedAt` (no "From"); the attachment lists (`/properties`, `/units`, `/owners`, `/work_orders`, `/bills`, `/occupancies`, `/corporate_entities` attachments) → `CreatedAtFrom`. *(spec; live 2026-08-27)*

### 15. `/gl_details` requires `PropertyId`, even though the spec marks it optional
Without it: `422 Required filter PropertyId is missing.` The 2026-12-09 spec documents one exception: `PropertyId` may be omitted when both `LastUpdatedOnFrom` and `LastUpdatedOnTo` are given and span 2 days or less. That exception hasn't been verified live.
One request can't span more than **3 months** between `DateFrom` and `DateTo`, so long histories are fetched in windows.
**SDK:** accepts either `DateFrom + DateTo + PropertyId`, or `DateFrom + DateTo + LastUpdatedOnFrom + LastUpdatedOnTo`. *(live 2026-08-27; spec)*

### 16. About 350 comma-joined UUIDs is the URL length ceiling
350 IDs work; 500 return `414 Request-URI Too Large` from AppFolio's front end.
**SDK:** splits multi-value ID filters into chunks of 300 (`maxIdsPerRequest`) and merges the results. *(live 2026-08-27)*

### 17. Hidden records are excluded unless you ask for them
`filters[IncludeHidden]=true` exists on properties, units, tenants, vendors, owners, bills, corporate entities and inventories. `/tenants` also needs `IncludeUnassigned=true` for unassigned tenants. *(live 2026-08-27; spec)*

### 18. `/bills` may filter by approval status by default
The `ApprovalStatus` filter accepts `All`, `Pending Approval` or `Approved`. Extraction code that needs every bill sends `ApprovalStatus=All`. The default when the filter is omitted is not documented. *(prod; unverified default)*

### 19. Multiple values are comma-separated strings
`filters[Id]=a,b,c`. **SDK:** pass an array; it is comma-joined. *(spec)*

## Pagination

### 20. Follow `next_page_path` exactly as given
It is a *path* (`/api/v0/bills?page[number]=2&filters[...]`), not a URL, and it already carries your filters. Re-sending the filters alongside it is an error.
**SDK:** requests it verbatim against the API origin. *(live 2026-08-27)*

### 21. `next_page_path` is `null` on the last page
The spec doesn't declare it nullable. **SDK:** an overlay fixes the type. *(spec; prod)*

### 22. Page sizes vary and can be capped silently
The default is 1,000. You can ask for less; asking for more is silently capped. `/gl_details` pages at 1,500 and **rejects** an explicit `page[size]`. Six list endpoints have no `page` parameter at all.
**SDK:** never sends `page` unless you set it, and only offers `page.size` where it's allowed. *(spec; live 2026-08-27)*

### 23. Response envelopes vary
Most lists return `{ data, next_page_path }`. Some return a bare array. `/leases` and `/leases/renewal_pricings` declare a single object in the spec, which is almost certainly wrong.
**SDK:** the parser accepts all three shapes. *(live 2026-08-27; spec; unverified which endpoints are bare)*

## Data formats

### 24. `/gl_details` dates are `MM/DD/YYYY` and amounts have thousands separators
`"08/27/2026"`, `"1,234.56"`. **SDK:** `parseAppFolioDate()`, `parseAmount()`, `parseAmountCents()`. *(live 2026-08-27)*

### 25. `/gl_details` `AccountingBasis` defaults to Cash
Pass `AccountingBasis: 'Accrual'` if your books are accrual. *(live 2026-08-27)*

### 26. `/gl_details` returns nothing for archived (hidden) properties
Even when queried directly by ID, and there's no `IncludeHidden` on this endpoint. Historical GL for sold or wound-down properties isn't retrievable through the Database API. *(live 2026-08-28)*

### 27. Field sets are an upper bound
AppFolio omits fields your credential isn't granted. **SDK:** every response field is optional in the types. *(spec; live 2026-08-27)*

### 28. Money is a string
Keep it a string until you need arithmetic, then use integer cents (`parseAmountCents`). *(spec)*

### 29. Dates and times are `YYYY-MM-DDTHH:mm:ssZ`, UTC, no milliseconds
**SDK:** `Date` inputs are serialized to that format. (In practice AppFolio also accepts milliseconds.) *(spec; prod)*

### 30. Records carry a `Link` with the legacy integer ID
For example `.../vendors/12345`. Useful for joining with Reports API data. *(prod)*

## Writes

### 31. Idempotency keys: 24-hour TTL, scoped per customer and request path
Same key + same body after completion → the stored response with `Idempotent-Replayed: true`. Same key + different body → `422 Idempotency-Key reuse with different request body is not allowed`. Same key while still processing → `409` + `Retry-After: 1`. Validation 422s are not stored (a retry re-validates). A PATCH/PUT that returned 5xx **re-executes** on retry.
**SDK:** every POST/PATCH/PUT gets a key, reused across retries of one call. *(spec)*

### 32. Concurrent PATCHes to the same record fail
**SDK:** serializes PATCHes per record (origin, database and path) across every client in one process. Separate processes can still collide. *(spec)*

### 33. Assigning users needs the right AppFolio role
Otherwise `422 "User not found."` (e.g. Leasing Agent for leads, Maintenance Tech for work orders). *(spec)*

### 34. Attachments are multipart with a form field named `File`
The spec describes `File` as a string ("Filename.file-extension"). Production code uploads binary multipart with field `File` and lets `fetch` set the boundary. *(prod; to be re-verified)*

### 35. `POST /bills` returns `{ Id, Number }`
The spec documents only `Id`. *(prod)*

### 36. Many plain `/bulk` endpoints are asynchronous
They return `202 { JobId }` like the `/bulk/async` ones. Poll `/jobs`.
**SDK:** these methods return a `Job`. *(spec)*

### 37. Corporate entity photos moved to attachments
From 2026-12-19, `GET /properties/photos` no longer returns corporate entity photos and `POST /properties/{id}/photos` rejects them. Use `corporateEntities.attachments` instead. *(changelog 2026-10-19)*

## Jobs

### 38. `finished` doesn't mean every record succeeded
Check `successful` on each `Result` entry. Results are kept for 7 days, after which `/jobs` returns 200 with empty `data`, the same as an unknown ID. *(spec)*

### 39. A `failed` job may have written some records
A bulk job isn't atomic: AppFolio saves its rows one at a time. A job that ends `failed` reports an empty `Result`, but rows before the failure can already be saved. Look them up before resubmitting, or you risk duplicates. (Statuses: `new`, `pending`, `running`, `finished`, `failed`; only the last two are terminal.)
**SDK:** `JobFailedError` says this in its hint. *(spec, `Job.Status` description)*

## Webhooks

### 40. The signing input is `header.base64url(body)`, despite `b64: false` in the header
The `X-JWS-Signature` header is a detached JWS (`<header>..<signature>`) whose header says `{"alg":"PS256","kid":…,"crit":["b64"],"b64":false}`. Under RFC 7797 that would mean "the raw body is signed". AppFolio's own example code instead signs `base64url(header) + "." + base64url(raw body)` (RSASSA-PSS, SHA-256, salt length 32), and its docs say the same (step 5). A strictly RFC 7797 verifier rejects real AppFolio webhooks.
**SDK:** verifies AppFolio's way first and also accepts the RFC 7797 form (both need AppFolio's private key). Only `PS256` is accepted. *(AppFolio stack-webhook-jws-examples, Python and Node, read 2026-12-09; to be confirmed with a live "Send Test Event")*

### 41. Verify the raw body bytes
Re-serialized JSON (e.g. `JSON.stringify(await req.json())`) changes whitespace and won't verify. In Next.js use `appfolio.webhooks.verifyRequest(request)`, which reads the raw bytes. *(spec; examples)*

### 42. Deliveries can repeat; batched payloads have no `event_id`
Dedupe on `event_id` (individual) or `batch_id` (batched). Batched payloads carry `resource_ids[]` instead of `resource_id`, and `extras` keyed by resource ID. *(spec)*

## Errors and availability

### 43. 533 Data Unavailable: maintenance or a locked resource
Scheduled maintenance runs 9 PM–4 AM Pacific and usually clears within 5 minutes. Has `Retry-After`. **SDK:** retried. *(spec)*

### 44. Error bodies are `{ code, message }` JSON (except 401)
Observed: 403 `"Insufficient permissions to access this API."`; 404 `"Requested Owner not found."` (retrieve) and
`"At least one of the requested resources was not found"` (list under a missing parent); 422 `"Invalid value passed.
filters[Id] must be in UUID format."`. A 401 is `text/plain`: `HTTP Token: Access denied.` **SDK:** parses both;
`error.appfolioMessage` holds the message. *(spec; live 2026-12-09)*

### 45. Some endpoints may be unavailable to your credential
With Basic credentials, `/leases`, `/corporate_entities` and `/inventory_locations` returned 403 *(live 2026-08-27)*.
With an OAuth credential granted 26 scopes, `doctor` found 26 GET endpoints reachable and 40 answering 403. Every
scope that was enabled worked except
**Bill Attachments**, which Developer Space grants only as *create* (see below): `/bills/attachments` answers 403 even
for a real bill ID. Run `appfolio-sdk doctor` to see what your credential can reach. *(live 2026-12-09)*

## Observed live (read-only, production, 2026-12-09)

Each comes from read-only runs of `pnpm test:live` against a production database (structure, counts and booleans
only; no values were recorded).

### 46. Every list answers `{ data, next_page_path }`, even unpaginated ones
All 25 list endpoints observed used the envelope; none returned a bare array. `gl_accounts` returned 3,902 rows in one
response with `next_page_path: null`. `owners.retrieve()` answers `{ data: { … } }`. **SDK:** the parser still accepts a
bare array for endpoints not yet observed.

### 47. The default page size is 1,000
`vendors` with no `page[size]` returned 1,000 rows and a next page; `gl_details` pages hold 1,500. **SDK:** auto-paging
follows `next_page_path`; set `page.size` only to make pages smaller.

### 48. `LastUpdatedAtFrom` is exclusive to the second
With the filter at a record's own `LastUpdatedAt`, the record is not returned; one second earlier, it is. `Z` and
`-06:00` offsets are both read correctly. So "cursor = newest `LastUpdatedAt` seen" skips records updated later in
that same second. **SDK:** `syncCursor()` uses the sync's start time minus a 60-second overlap; the note is on every
`LastUpdatedAtFrom` filter.

### 49. gl_details `DateFrom` and `DateTo` are inclusive
`DateFrom = DateTo = day` returns that day's rows.

### 50. Response fields are null far more often than the spec says
146 fields across 13 of the 19 endpoints that returned data came back `null` without being declared nullable.
**SDK:** every response field is typed `T | null | undefined` (`RESPONSE_NULLS = 'all'` in the generator).

### 51. Some numbers are strings, and some date-times are dates
Decimal strings where the spec says number: `Property.NsfFee`, `RecurringCharge.Amount`, `Tenant.CurrentRent`,
`Unit.Amenities[].Price`, `Vendor.WorkOrderAdjustment`. `YYYY-MM-DD` where the spec says date-time:
`Property.ManagementStartDate`, `Property.CurrentManagementFeePolicy.StartDate`. **SDK:** corrected in overlay 60; use
`parseAmountCents()`.

### 52. Fields missing from the spec, and wrong formats
Returned but undocumented: `Bill.Reference`, `Payable.LineItems[].PayerName`,
`Payable.LineItems[].PayerAddress.IsPrimary`. Mislabeled: `Payable.CheckNumber` is free text (spec: uuid);
`PayerAddress.PostalCode` is a ZIP code (spec: date). **SDK:** corrected in overlay 60.

### 53. Permission is checked before validation; the nil UUID is invalid
An endpoint you aren't entitled to answers 403 whatever the filters; one you are entitled to answers 400/404/422 to a
bad probe. AppFolio rejects `00000000-0000-0000-0000-000000000000` as "not in UUID format". **SDK:** `doctor` probes
with a well-formed v4 UUID and counts 400/404/422 as reachable.

### 54. No rate-limit headers
Successful responses carry no `X-RateLimit-*` headers; only a 429's `Retry-After` reveals the limit. **SDK:** the
limiter is client-side (§ Rate limits).

### 55. Bills: `ApprovalStatus` is null where approvals aren't used
Every bill in a database without bill approvals had `ApprovalStatus: null` and was returned without the
`ApprovalStatus` filter. Whether *unapproved* bills are excluded by default is still unverified. **SDK:** `retrieve()`
sends `ApprovalStatus: 'All'`.

### 56. Bill attachments can be uploaded but never listed
Developer Space offers the Bill Attachments scope only as *Create Only* (`File`, `BillId`), even with Full Access, so
`GET /bills/attachments` answers 403. You can't check which files a bill already has. **SDK:** a note on
`bills.attachments.list()`; keep the `Id` that `bills.attachments.create()` returns. *(Developer Space and live,
2026-12-10)*

### 57. Field permissions show what the API lets you write
Full Access sets each field to the most it allows, which documents writability: on Bills, `Id` is read-only,
`CashAccountId` is read + create (no update), `AttachmentURL` is create-only (in the spec only on the bulk bill body),
most others read + update + create. **SDK:** `BillUpdateParams` already omits `CashAccountId`. *(Developer Space,
2026-12-10)*

### 58. One webhook listener URL per developer account
Developer Space takes a single "Partner's Listener URL" for every subscribed topic and every database, with a checkbox
per topic. A receiver must route on `event.topic` and `event.database_id`. Topics offered (2026-12-10): bills, charges,
delinquent charges, GL accounts, GL details, journal entries, leads, owner groups, owners, properties, property
groups, recurring charges, rental applications, tenants, **resident service details** (not in the spec; wire name
unverified), units, vendors, work orders. **SDK:** `WebhookTopic` is open-ended, so unlisted topics type-check.
*(Developer Space, 2026-12-10)*

### 59. No practice database
Developer Space no longer offers a practice database to this developer account, so live writes can't be verified
without writing to production. *(Developer Space, 2026-12-10)*

## Still unverified

### 60. Open questions
- Production code coerces `CatsAllowed`/`DogsAllowed` from `"Yes"`/`"No"` strings and `PaymentTerms` from a string.
  These may be defensive rather than observed. *(prod)*
- Which changes bump `LastUpdatedAt` besides the documented bill exception; the default of
  `ManagementCompanyAsVendor` (work orders). *(AI eval, 2026-12-09)*
- Live writes (no practice database is available): the multipart upload format through this SDK (production code
  already sends the same `File` part), `Idempotent-Replayed`, whether an attachment's `Name` is the uploaded
  filename, async job results.
- Needs scopes this credential lacks: the `/leases` envelope, notes, unit types, community associations.
- Needs a live delivery: the webhook signing input (#40 follows AppFolio's example code).
- Whether an OAuth token works across every database the credential covers (only one database was available).
