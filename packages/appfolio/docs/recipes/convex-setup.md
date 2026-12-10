# Convex setup

Convex queries and mutations can't make network calls, so use the SDK inside **actions**.

```sh
npx convex env set APPFOLIO_CLIENT_ID …
npx convex env set APPFOLIO_CLIENT_SECRET …
npx convex env set APPFOLIO_DEVELOPER_ID …
npx convex env set APPFOLIO_DATABASE_ID …
```

```ts
// convex/appfolio.ts
'use node'; // optional: the SDK also runs in Convex's default runtime
import { AppFolio, syncCursor } from 'appfolio-sdk';
import { internalAction } from './_generated/server';
import { internal } from './_generated/api';

const appfolio = new AppFolio(); // reads process.env

export const syncVendors = internalAction({
  args: {},
  handler: async (ctx) => {
    const cursor = syncCursor(await ctx.runQuery(internal.cursors.get, { name: 'vendors' }));
    const batch: unknown[] = [];
    for await (const vendor of appfolio.vendors.list({ filters: { LastUpdatedAtFrom: cursor.since, IncludeHidden: true } })) {
      batch.push(vendor);
      if (batch.length === 200) await ctx.runMutation(internal.vendors.upsertMany, { vendors: batch.splice(0) });
    }
    if (batch.length) await ctx.runMutation(internal.vendors.upsertMany, { vendors: batch });
    await ctx.runMutation(internal.cursors.set, { name: 'vendors', value: cursor.next });
  },
});
```

## Notes

- **Token and rate-limit state are per action invocation** (in memory). OAuth tokens last ~5 minutes, so a fresh
  token per run costs one extra request. Schedule syncs (`crons.ts`) rather than running many actions in parallel on
  one credential.
- **Action time limits**: large backfills can exceed one action's runtime. Split the work by filters (a date window
  or a chunk of IDs per action), save progress after each chunk, and schedule the next with
  `ctx.scheduler.runAfter`. A list can't be resumed from a stored page.
- Sensitive fields are stripped from responses by default, which keeps them out of your Convex tables.
