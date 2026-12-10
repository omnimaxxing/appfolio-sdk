/**
 * The acceptance examples, as real code. Type-checked in CI and run end to end against
 * the mock server in Phase 6.
 */
import { AppFolio, parseAmountCents, syncCursor, toFile } from 'appfolio-sdk';
import type { Db } from './db.ts';

/** 1. Incremental sync with a cursor. */
export async function incrementalVendorSync(appfolio: AppFolio, db: Db): Promise<number> {
  const cursor = syncCursor(await db.getCursor('vendors'));
  let count = 0;
  for await (const vendor of appfolio.vendors.list({
    filters: { LastUpdatedAtFrom: cursor.since, IncludeHidden: true },
  })) {
    await db.upsertVendor(vendor);
    count++;
  }
  await db.setCursor('vendors', cursor.next);
  return count;
}

/** 2. GL details: PropertyId required, auto-chunked past 300 IDs, run serially, accrual basis. */
export async function glTotalCents(appfolio: AppFolio, propertyIds: string[]): Promise<number> {
  let debits = 0;
  for await (const row of appfolio.glDetails.list({
    filters: { PropertyId: propertyIds, AccountingBasis: 'Accrual', DateFrom: '2026-01-01', DateTo: '2026-03-31' },
  })) {
    debits += row.Debit ? parseAmountCents(row.Debit) : 0;
  }
  return debits;
}

/** 3. Create a bill with an attachment, safely re-submittable for 24h. */
export async function createBillWithPdf(
  appfolio: AppFolio,
  invoice: { id: string; vendorId: string; propertyId: string; glAccountId: string; amount: string },
  pdfBytes: Uint8Array,
): Promise<string> {
  const { Id } = await appfolio.bills.create(
    {
      VendorId: invoice.vendorId,
      PropertyId: invoice.propertyId,
      InvoiceDate: new Date(),
      DueDate: new Date(Date.now() + 30 * 86_400_000),
      TotalAmount: invoice.amount,
      LineItems: [{ GlAccountId: invoice.glAccountId, Amount: invoice.amount, Description: `Invoice ${invoice.id}` }],
    },
    { idempotencyKey: `invoice-${invoice.id}` },
  );
  if (!Id) throw new Error('AppFolio returned no bill Id');
  await appfolio.bills.attachments.create(Id, { File: await toFile(pdfBytes, 'invoice.pdf') });
  return Id;
}

/** 4. Bulk + job. */
export async function bulkCharges(
  appfolio: AppFolio,
  db: Db,
  rows: AppFolio.ChargeBulkCreateAsyncParams['data'],
): Promise<{ succeeded: number; failed: string[] }> {
  const job = await appfolio.charges.bulkCreateAsync({ data: rows });
  await db.saveJobId(job.id);
  const { succeeded, failed } = await job.wait({ onProgress: (status) => console.log(status.Status) });
  return { succeeded: succeeded.length, failed: failed.map((f) => f.error) };
}

/** 5. Errors. */
export async function firstLeaseOrWarn(appfolio: AppFolio): Promise<AppFolio.Lease | undefined> {
  try {
    return await appfolio.leases.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).first();
  } catch (e) {
    if (e instanceof AppFolio.PermissionDeniedError) {
      console.warn(e.hint);
      return undefined;
    }
    throw e;
  }
}

/** 6. A second database (e.g. practice) on the same credential. */
export function practiceClient(appfolio: AppFolio, practiceDatabaseId: string): AppFolio {
  return appfolio.withDatabase(practiceDatabaseId);
}
