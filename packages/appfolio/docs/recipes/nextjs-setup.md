# Next.js setup

```sh
pnpm add appfolio-sdk server-only
```

`.env.local` (never commit it):

```
APPFOLIO_CLIENT_ID=…
APPFOLIO_CLIENT_SECRET=…
APPFOLIO_DEVELOPER_ID=…
APPFOLIO_DATABASE_ID=…
```

```ts
// src/lib/appfolio.ts
import 'server-only';
import { AppFolio } from 'appfolio-sdk';

export const appfolio = new AppFolio();
```

Use it from server components, server actions and route handlers:

```tsx
// app/vendors/page.tsx (a server component)
import { appfolio } from '@/lib/appfolio';
import { AppFolio } from 'appfolio-sdk';

export default async function VendorsPage() {
  const vendors = await appfolio.vendors.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).toArray({ limit: 25 });
  return <ul>{vendors.map((v) => <li key={v.Id}>{v.CompanyName ?? v.Id}</li>)}</ul>;
}
```

## Notes

- **Never import `lib/appfolio` into a client component.** `server-only` turns that into a build error; the client
  itself also refuses to run in a browser.
- **Caching**: every request is sent with `cache: 'no-store'`. To opt into Next's data cache, pass
  `fetchOptions` (per client or per call): `appfolio.withOptions({ fetchOptions: { next: { revalidate: 300 } } })`.
- **Edge runtime** works (WebCrypto and fetch only). `toFile` with file paths needs Node (`appfolio-sdk/node`).
- **Serverless**: OAuth tokens and rate-limit counters live in memory per instance. Tokens last ~5 minutes, so that's
  fine; for many concurrent instances on one credential, keep request volume modest (limits are per credential).
- **Workspace / local link**: `pnpm add appfolio-sdk@link:../appfolio-sdk/packages/appfolio` and add
  `transpilePackages: ['appfolio-sdk']` only if you link source; the published package ships compiled JS.
