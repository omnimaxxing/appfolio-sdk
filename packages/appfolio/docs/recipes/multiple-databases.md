# Multiple databases (e.g. production and practice)

One OAuth credential can be allowed on several AppFolio databases. The database is chosen per request with the
`X-AppFolio-Database-ID` header, which the client sets from `databaseId`.

```ts
import { AppFolio } from 'appfolio-sdk';

export const appfolio = new AppFolio(); // APPFOLIO_DATABASE_ID: production
export const practice = appfolio.withDatabase(process.env.APPFOLIO_PRACTICE_DATABASE_ID!);

// Experiment and write in practice; read production.
await practice.vendors.notes.create(vendorId, { Body: 'Test note' });
const vendors = await appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).first();
```

Reading all of something from both databases:

```ts
async function countUnits(client: AppFolio): Promise<number> {
  let count = 0;
  for await (const _unit of client.units.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH, IncludeHidden: true } })) count++;
  return count;
}
const [production, inPractice] = [await countUnits(appfolio), await countUnits(practice)];
```

## Notes

- `withDatabase()` clients **share the OAuth token and the rate limiter** with their parent: AppFolio's limits are
  per credential, not per database.
- **Job IDs belong to a database.** Wait on a job with the client that created it.
- Webhook events say which database they came from: `appfolio.withDatabase(event.database_id)`.
- A database the credential isn't allowed on answers `401`.
- Basic Auth credentials are per database and don't use the header; `withDatabase()` is for OAuth.
