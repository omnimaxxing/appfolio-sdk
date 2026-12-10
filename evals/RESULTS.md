# AI eval results

## Run 2026-12-09

**10/10 compile. 10/10 behave correctly** (target: 10/10 and ≥ 9/10).

Setup: each of the 10 tasks in `tasks.md` went to a fresh agent (Claude Sonnet, no repo access) in an isolated
directory with only the **packed** package (`pnpm pack` output: `dist/` with TSDoc, AGENTS.md, api.md, docs/,
skill/). Solutions (`runs/2026-12-09/*.ts`) were type-checked with a strict NodeNext consumer config, then run by
`harness.ts` against the mock AppFolio from the same packed build.

| Task | Compiles | Behaves | What the harness checks |
|---|---|---|---|
| 01 vendors since | ✓ | ✓ | all 1,367 matching vendors across pages; `IncludeHidden` sent |
| 02 bill with PDF | ✓ | ✓ | one bill across two calls (idempotent), total 300.50, 2 line items, attachment named correctly |
| 03 webhook handler | ✓ | ✓ | 200 + one `onEvent` for a valid event; duplicate ignored; 401 on tampered body and missing header |
| 04 bulk charges | ✓ | ✓ | succeeded/failed split by ReferenceId with AppFolio's error message |
| 05 GL debits | ✓ | ✓ | exact cents over 320 properties (2 ID chunks); accrual; date range sent |
| 06 find tenant | ✓ | ✓ | record, `null` when missing, 403 propagates |
| 07 sync work orders | ✓ | ✓ | full first run; a change made *during* the run is caught next run; no cursor saved on failure |
| 08 leases or empty | ✓ | ✓ | 403 → `{ [], false }`; all leases otherwise; 500 propagates |
| 09 complete work order | ✓ | ✓ | PATCH `/work_orders/{id}` with `WorkOrderStatus: 'Completed'`; deprecated `Status` untouched |
| 10 two databases | ✓ | ✓ | counts from both databases; both database headers used |

**Harness validation (negative control):** deliberately buggy solutions all fail: first page only (01), no
idempotency key (02), `null` on any error (06), end-of-sync cursor (07; caught only after the harness was strengthened
with response latency, see below), deprecated `Status` field (09).

**Re-run against the final build** (after the changes below, re-packed): 10/10 compile, 10/10 behave correctly.

### Environment issue (ours)

The sandbox's TypeScript 7 lacked its native platform package (and `undici-types`), so the first agents could not
run `tsc` and checked types by reading `.d.ts` files. Fixed mid-run; the later agents type-checked successfully. All
solutions were compiled by us afterwards.

### Feedback from the agents → changes

| Feedback | Change |
|---|---|
| A JWKS fetch failure was reported as `unknown_kid`, so a route would answer 401 during *our* outage (03) | Now throws `APIConnectionError` (answer 5xx; AppFolio retries). Test added; recipe updated |
| AGENTS.md error example returned `null` on `PermissionDeniedError`, a trap for "null only when missing" (06) | Split into "find or null" and "tolerate a missing scope (403 on a list)" examples |
| Rule 3 "everything" didn't mention hidden records (01, 10) | Rule 3 now says `IncludeHidden: true`; notes lists without required filters |
| No count/total; `toArray` cap not in AGENTS.md (10) | Rule 4 documents both |
| `Date` conversion: UTC and whole seconds not stated (01, 09) | TSDoc format notes and AGENTS.md "Dates" paragraph |
| `glDetails.list` example logged `glDetail.Id`, which doesn't exist (05) | Example generator logs a field the record has (`LineItemId`) |
| `parseAmountCents("")` throws on credit-only GL rows (05) | `""` → 0 |
| `retrieve()` including hidden records only in TSDoc (06) | api.md and AGENTS.md say so |
| Webhook-handler cursor/outage semantics, idempotent replay and re-uploads, job result matching, clock skew (02, 04, 07) | Recipes updated (bill, bulk, incremental sync, webhooks) |
| Mock attachments had `FileName`, not AppFolio's `Name` (02) | Mock attachment records now `{ Id, Name, ContentType, CreatedAt, EntityId, URL }` |
| Inclusive bounds, filter defaults, what bumps `LastUpdatedAt` (01, 05, 07) | Listed as Phase 9 questions in gotchas.md |
| `WorkOrder.AssignedUser` "empty" (07) | Not a defect: the type has Name/FirstName/LastName/Id |

## Addendum 2026-12-09 (after Phase 9): nullable response types

Phase 9 made every response field `T | null | undefined` (live data had 146 undeclared nulls). Against that build,
the original solutions score **9/10 compile, 10/10 behave**: task 04 tested `record.ReferenceId === undefined`, which
no longer type-checks because a job result's `ReferenceId` may be `null`. The compile error is correct (the old check
let a `null` through into a `Set<string>`).

AGENTS.md now says to test with `== null` / `??`. Task 04 was re-run by a fresh agent (Claude Sonnet, packed package
only): it compiled on the first try, used `!= null`, and **passes** the harness
(`runs/2026-12-09/task-04-bulk-charges.rerun-nullable.ts`). Its feedback: `api.md` doesn't mention the exported
`JobResultRecord` type; whether a helper should catch `JobFailedError` is left to the caller.

## Re-grade 2026-12-10 (after the pre-release review fixes)

Against the re-packed final build (job-ID validation, mock UUID validation, credential-based sharing), with the task 04
re-run solution: **10/10 compile, 10/10 behave correctly.**

## Run 2026-12-10: the public build (no AppFolio documentation text)

The published package carries none of AppFolio's descriptions or examples; every description is our own, written
from the API's structure and our live observations, then checked for truth against the private spec.
Same 10 tasks, fresh agents (Claude Sonnet), packed `appfolio-sdk@0.1.0` only, same hidden harness.

**10/10 compile, 10/10 behave correctly** (target ≥ 9/10). No change from the build with AppFolio's text.
Re-graded against the final 0.1.0 tarball (after the truth-check fixes and the `x-sdk`/`afsdk_` renames): still
10/10 compile and 10/10 behave.

Doc notes from the agents (applied or recorded): an "at or after T" line for the exclusive `LastUpdatedAtFrom`
boundary; `IncludeHidden` not visible in `api.md`'s one-line entries; whether a completed work order also needs
`CompletedOn` is still unknown; a cents-to-string formatter would help when summing amounts.
