import { syncCursor } from 'appfolio-sdk';
import { appfolio } from '@/lib/appfolio';

// A real app stores the cursor and records in its database.
let savedCursor: string | undefined;
const store = new Map<string, unknown>();

export const dynamic = 'force-dynamic';

export async function GET() {
  const cursor = syncCursor(savedCursor);
  let changed = 0;
  for await (const vendor of appfolio.vendors.list({
    filters: { LastUpdatedAtFrom: cursor.since, IncludeHidden: true },
  })) {
    if (vendor.Id) store.set(vendor.Id, vendor);
    changed++;
  }
  savedCursor = cursor.next; // only after the loop succeeded
  return Response.json({
    since: cursor.since,
    changed,
    total: store.size,
    next: cursor.next,
    rateLimit: appfolio.rateLimit.status(),
  });
}
