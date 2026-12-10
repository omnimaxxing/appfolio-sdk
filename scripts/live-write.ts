/**
 * `pnpm test:live:write`: live write checks against the PRACTICE database only.
 *
 * Refuses to run unless APPFOLIO_LIVE_WRITES=practice and APPFOLIO_PRACTICE_DATABASE_ID is set (and differs from
 * APPFOLIO_DATABASE_ID). Every request goes through a fetch guard that throws before sending anything not addressed
 * to the practice database.
 *
 * Steps (each independent; a 403 is recorded and the run continues):
 *   1. vendor note: create, then update                         (notes can't be deleted: one test note remains)
 *   2. idempotency: replay a note create with the same key; reuse the key with a different body
 *   3. multipart: attach a tiny PDF to a work order, read it back, delete it   (fully reversible)
 *   4. async job: vendors.bulkCreate with one valid row and one nameless row  (one test vendor remains)
 *   5. bill + attachment: a $1.00 bill with a PDF                (bills can't be deleted: one test bill remains)
 *
 * Writes spec/observed/<date>/writes.json: statuses, response keys, booleans, counts and AppFolio's messages.
 * Created IDs (practice data) are printed for cleanup, not saved.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppFolio, toFile } from '../packages/appfolio/src/index.ts';
import { privateSpecDir } from '../packages/codegen/src/load.ts';

export class LiveWriteRefusal extends Error {}

/** The practice database ID, or a refusal explaining what's missing. */
export function practiceTarget(env: Record<string, string | undefined>): string {
  if (env.APPFOLIO_LIVE_WRITES !== 'practice') {
    throw new LiveWriteRefusal('Refusing to write: set APPFOLIO_LIVE_WRITES=practice (only after gate G2).');
  }
  const practice = env.APPFOLIO_PRACTICE_DATABASE_ID?.trim();
  if (!practice) throw new LiveWriteRefusal('Refusing to write: APPFOLIO_PRACTICE_DATABASE_ID is not set.');
  if (practice === env.APPFOLIO_DATABASE_ID?.trim()) {
    throw new LiveWriteRefusal('Refusing to write: APPFOLIO_PRACTICE_DATABASE_ID equals APPFOLIO_DATABASE_ID.');
  }
  return practice;
}

/** A fetch that throws before sending any API request not addressed to `practiceId`. */
export function guardFetch(practiceId: string, inner: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.startsWith('/api/')) {
      const database = new Headers(init?.headers).get('X-AppFolio-Database-ID');
      if (database !== practiceId) {
        throw new LiveWriteRefusal(
          `Blocked ${init?.method ?? 'GET'} ${url.pathname}: not addressed to the practice database.`,
        );
      }
    }
    return inner(input, init);
  };
}

// A minimal one-page PDF.
const PDF = new TextEncoder().encode(
  '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
);

const keys = (value: unknown) => (value && typeof value === 'object' ? Object.keys(value).sort() : typeof value);

function describeError(error: unknown) {
  const e = error as Error & { status?: number; appfolioMessage?: string; errors?: unknown };
  return { threw: e.constructor?.name, status: e.status, message: e.appfolioMessage ?? e.message, errors: e.errors };
}

/** Runs the write checks with an already-guarded client. Returns structure-only results. */
export async function runLiveWrites(
  appfolio: AppFolio,
  log: (line: string) => void = console.log,
): Promise<Record<string, unknown>> {
  const label = `appfolio-sdk live test ${new Date().toISOString().slice(0, 19)}Z`;
  const results: Record<string, unknown> = {};
  const created: string[] = [];
  async function step(name: string, run: () => Promise<unknown>) {
    log(`- ${name}`);
    try {
      results[name] = await run();
    } catch (error) {
      results[name] = describeError(error);
    }
  }
  const everything = { LastUpdatedAtFrom: AppFolio.EPOCH } as const;

  const vendor = await appfolio.vendors.list({ filters: everything }).first();
  if (!vendor?.Id) throw new Error('The practice database has no vendors to attach notes to.');
  const vendorId = vendor.Id;

  await step('vendor note: create, update', async () => {
    const note = await appfolio.vendors.notes.create(vendorId, { Body: `${label}: note` }).withResponse();
    const noteId = note.data.Id;
    if (!noteId)
      return { createStatus: note.response.status, createKeys: keys(note.data), updated: 'no note Id returned' };
    created.push(`vendor note ${noteId} on vendor ${vendorId}`);
    const updated = await appfolio.vendors.notes
      .update(vendorId, noteId, { Body: `${label}: note (updated)` })
      .withResponse();
    return {
      createStatus: note.response.status,
      createKeys: keys(note.data),
      updateStatus: updated.response.status,
      updateKeys: keys(updated.data),
    };
  });

  await step('idempotency: replay and key reuse', async () => {
    const idempotencyKey = `afsdk_live_${crypto.randomUUID()}`;
    const body = { Body: `${label}: idempotency` };
    const first = await appfolio.vendors.notes.create(vendorId, body, { idempotencyKey }).withResponse();
    if (first.data.Id) created.push(`vendor note ${first.data.Id} on vendor ${vendorId}`);
    const second = await appfolio.vendors.notes.create(vendorId, body, { idempotencyKey }).withResponse();
    let reuse: unknown = 'accepted (no error)';
    try {
      await appfolio.vendors.notes.create(vendorId, { Body: `${label}: different body` }, { idempotencyKey });
    } catch (error) {
      reuse = describeError(error);
    }
    return {
      firstReplayed: first.idempotentReplayed,
      secondReplayed: second.idempotentReplayed,
      sameNoteId: first.data.Id !== undefined && first.data.Id === second.data.Id,
      replayHeader: second.response.headers.get('Idempotent-Replayed'),
      reuseWithDifferentBody: reuse,
    };
  });

  await step('multipart: work order attachment (created, read back, deleted)', async () => {
    const workOrder = await appfolio.workOrders.list({ filters: everything }).first();
    if (!workOrder?.Id) return { skipped: 'no work order in the practice database' };
    const filename = 'rsl-sdk-live-test.pdf';
    const upload = await appfolio.workOrders.attachments
      .create(workOrder.Id, { File: await toFile(PDF, filename, { contentType: 'application/pdf' }) })
      .withResponse();
    const attachmentId = (upload.data as { Id?: string | null }).Id;
    const listed = await appfolio.workOrders.attachments.list({ filters: { WorkOrderId: workOrder.Id } }).toArray();
    const found = listed.find((a) => a.Id === attachmentId);
    let deleted: unknown = 'not attempted';
    if (attachmentId) {
      try {
        await appfolio.workOrders.attachments.delete(workOrder.Id, attachmentId);
        const after = await appfolio.workOrders.attachments.list({ filters: { WorkOrderId: workOrder.Id } }).toArray();
        deleted = !after.some((a) => a.Id === attachmentId);
      } catch (error) {
        deleted = describeError(error);
        created.push(`work order attachment ${attachmentId} on work order ${workOrder.Id}`);
      }
    }
    return {
      uploadStatus: upload.response.status,
      uploadKeys: keys(upload.data),
      listedAfterUpload: Boolean(found),
      nameIsUploadedFilename: found ? found.Name === filename : 'not found',
      contentType: found?.ContentType ?? null,
      deletedAndGone: deleted,
    };
  });

  await step('async job: vendors.bulkCreate (one valid row, one nameless row)', async () => {
    const statuses = new Set<string>();
    const job = await appfolio.vendors.bulkCreate({
      data: [
        {
          ReferenceId: 'rsl-live-ok',
          CompanyName: `${label}: vendor`,
          IsCompany: true,
          UseCompanyNameAsTaxpayerName: true,
        },
        // No company or person name: expected to fail validation inside the job.
        { ReferenceId: 'fail-rsl-live-nameless', IsCompany: false, UseCompanyNameAsTaxpayerName: false },
      ],
    });
    const result = await job.wait({ pollInterval: 3_000, onProgress: (record) => statuses.add(String(record.Status)) });
    for (const record of result.succeeded) {
      if (record.ResourceId) created.push(`vendor ${record.ResourceId} (${record.ReferenceId})`);
    }
    return {
      statusesSeen: [...statuses],
      counts: result.counts,
      succeededKeys: keys(result.succeeded[0]),
      failed: result.failed.map((f) => ({ ReferenceId: f.record.ReferenceId, errors: f.errors })),
    };
  });

  await step('bill + attachment', async () => {
    const property = await appfolio.properties.list({ filters: everything }).first();
    const accounts = await appfolio.glAccounts.list().toArray({ limit: 2_000 });
    const account = accounts.find((a) => a.AccountType === 'Expense') ?? accounts[0];
    if (!property?.Id || !account?.Id) return { skipped: 'no property or GL account in the practice database' };
    const today = new Date();
    const bill = await appfolio.bills
      .create(
        {
          VendorId: vendorId,
          PropertyId: property.Id,
          InvoiceDate: today,
          DueDate: today,
          TotalAmount: '1.00',
          Reference: label.slice(0, 40),
          LineItems: [{ GlAccountId: account.Id, Amount: '1.00', Description: label }],
        },
        { idempotencyKey: `afsdk_live_bill_${crypto.randomUUID()}` },
      )
      .withResponse();
    const billId = bill.data.Id;
    if (billId) created.push(`bill ${billId} (Reference "${label.slice(0, 40)}")`);
    let attachment: unknown = 'no bill Id';
    if (billId) {
      try {
        const upload = await appfolio.bills.attachments
          .create(billId, { File: await toFile(PDF, 'rsl-sdk-live-test.pdf', { contentType: 'application/pdf' }) })
          .withResponse();
        attachment = { status: upload.response.status, keys: keys(upload.data) };
      } catch (error) {
        attachment = describeError(error);
      }
    }
    return { createStatus: bill.response.status, createKeys: keys(bill.data), attachment };
  });

  log('\nLeft in the practice database (delete by hand if you like):');
  for (const item of created) log(`  ${item}`);
  return results;
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  for (const file of ['.env.local', '.env']) {
    try {
      process.loadEnvFile(join(root, file));
    } catch {
      // optional
    }
  }
  let practiceId: string;
  try {
    practiceId = practiceTarget(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
  console.log(`Live write checks against the PRACTICE database ${practiceId.slice(0, 6)}… (about 25 requests).`);
  const appfolio = new AppFolio({ databaseId: practiceId, fetch: guardFetch(practiceId), logLevel: 'warn' });
  const results = await runLiveWrites(appfolio);
  const date = new Date().toLocaleDateString('en-CA');
  // Observations are private (structure and counts from a real database): the companion repo's spec/observed.
  const outDir = join(privateSpecDir(), 'observed', date);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'writes.json'), `${JSON.stringify({ date, database: 'practice', results }, null, 2)}\n`);
  console.log(JSON.stringify(results, null, 2));
  console.log(`\nwrote ${join(privateSpecDir(), 'observed', date)}/writes.json`);
}
