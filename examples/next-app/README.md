# next-app: appfolio-sdk in Next.js

App Router example: a server component listing vendors, a server action writing to the practice database, a
webhook route and an incremental-sync route.

```sh
pnpm --filter next-app dev     # builds the SDK, then http://localhost:3000
```

Runs against the built-in mock AppFolio unless `APPFOLIO_CLIENT_ID` is set (copy `.env.example` to `.env.local`).
Writes go only to `APPFOLIO_PRACTICE_DATABASE_ID`.

Try the webhook route in mock mode:

```sh
curl -s localhost:3000/api/appfolio/webhook > /tmp/signed.json
curl -s -X POST localhost:3000/api/appfolio/webhook \
  -H "x-jws-signature: $(jq -r .signature /tmp/signed.json)" -H 'content-type: application/json' \
  --data-binary "$(jq -r .body /tmp/signed.json)"
```

`src/lib/appfolio.ts` imports the mock only for this demo. A real app's version is three lines:
`import 'server-only'`, `import { AppFolio } from 'appfolio-sdk'`, `export const appfolio = new AppFolio()`.
