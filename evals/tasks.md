# AI eval tasks

Each task is given to a fresh agent that sees only the installed package (`node_modules/appfolio-sdk`: dist with TSDoc, AGENTS.md, api.md, docs/). It writes `solution.ts`; we type-check it and run it against the mock AppFolio with a hidden harness (`evals/harness.ts`).

Target: 10/10 compile, at least 9/10 behave correctly.

## 01-vendors-since: Vendors updated since a date

Return every vendor (including hidden/archived vendors) whose record was updated at or after `since`. There can be thousands: make sure you get all of them, not just the first page.

```ts
export async function vendorsUpdatedSince(appfolio: AppFolio, since: Date): Promise<Vendor[]>
```

## 02-bill-with-pdf: Create a bill with two line items and a PDF

Create an AppFolio bill for the vendor and property in `input`, with one bill line item per entry in `input.lines` (GL account, amount, description), invoice date and due date from the input, and a total equal to the sum of the line amounts. Attach `input.pdf` as a PDF named `invoice-<invoiceId>.pdf`. Return the new bill's Id. Calling this twice with the same `invoiceId` (e.g. after a timeout) must NOT create a second bill.

```ts
export async function createBillWithAttachment(appfolio: AppFolio, input: { invoiceId: string; vendorId: string; propertyId: string; invoiceDate: string; dueDate: string; lines: { glAccountId: string; amount: string; description: string }[]; pdf: Uint8Array }): Promise<string>
```

## 03-webhook-handler: Verify webhooks in a route handler

Return a Next.js-style route handler for AppFolio webhooks. It must verify the request's signature and answer 401 when verification fails. For a valid event it calls `onEvent(event)` once and answers 200. AppFolio sometimes delivers the same event twice: a repeated delivery must answer 200 without calling `onEvent` again (keeping seen IDs in memory is fine).

```ts
export function createWebhookHandler(appfolio: AppFolio, onEvent: (event: AnyWebhookEvent) => Promise<void>): (request: Request) => Promise<Response>
```

## 04-bulk-charges: Bulk create charges and report failures

Create all the given charges in AppFolio in one bulk operation, wait for it to complete, and report which charge ids succeeded and which failed (with AppFolio's error message for each failure). Use each charge's `id` as the reference that ties results back to input rows.

```ts
export async function bulkCreateCharges(appfolio: AppFolio, charges: { id: string; occupancyId: string; glAccountId: string; amount: string; chargedOn: string }[]): Promise<{ succeeded: string[]; failed: { id: string; error: string }[] }>
```

## 05-gl-debits: Total GL debits for properties

Return the total of all general ledger detail debits, in integer cents, for the given properties between `from` and `to` (YYYY-MM-DD, at most 3 months apart), on an accrual basis. `propertyIds` can contain several hundred IDs.

```ts
export async function totalDebitsCents(appfolio: AppFolio, propertyIds: string[], from: string, to: string): Promise<number>
```

## 06-find-tenant: Find a tenant or null

Return the tenant with this Id, or null if AppFolio has no such tenant. Any other error (permissions, outages) must propagate to the caller.

```ts
export async function findTenant(appfolio: AppFolio, id: string): Promise<Tenant | null>
```

## 07-sync-work-orders: Incremental work order sync

Sync work orders into `store`. The first run (no cursor yet) imports every work order; later runs fetch only work orders changed since the previous run. Never miss a change, including changes made while a sync is running. Only save the new cursor after the sync succeeded. Return how many work orders were upserted.

```ts
export async function syncWorkOrders(appfolio: AppFolio, store: { getCursor(): Promise<string | null>; setCursor(value: string): Promise<void>; upsert(workOrder: WorkOrder): Promise<void> }): Promise<number>
```

## 08-leases-or-empty: Leases, tolerating missing access

Return all leases. Some API credentials are not allowed to read leases: in that case return `{ leases: [], available: false }` instead of throwing. Other errors must propagate.

```ts
export async function listLeasesOrEmpty(appfolio: AppFolio): Promise<{ leases: Lease[]; available: boolean }>
```

## 09-complete-work-order: Mark a work order completed

Mark the work order as completed in AppFolio. Use the current (non-deprecated) status field.

```ts
export async function markWorkOrderCompleted(appfolio: AppFolio, workOrderId: string): Promise<void>
```

## 10-two-databases: Count units in production and practice

`appfolio` is configured for the production database. Count all units in production and all units in the practice database `practiceDatabaseId` (same API credential).

```ts
export async function countUnitsInBoth(appfolio: AppFolio, practiceDatabaseId: string): Promise<{ production: number; practice: number }>
```

