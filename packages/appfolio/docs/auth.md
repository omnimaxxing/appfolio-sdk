# Authentication

## OAuth 2.0 client credentials (default)

```ts
const appfolio = new AppFolio({
  clientId: process.env.APPFOLIO_CLIENT_ID, // these four are the defaults: you can omit them
  clientSecret: process.env.APPFOLIO_CLIENT_SECRET,
  developerId: process.env.APPFOLIO_DEVELOPER_ID,
  databaseId: process.env.APPFOLIO_DATABASE_ID,
});
```

- The SDK posts `grant_type=client_credentials` to `https://api.appfolio.com/oauth/token` and sends
  `Authorization: Bearer <token>`, `X-AppFolio-Developer-ID` and `X-AppFolio-Database-ID` on every request.
- Tokens are cached in memory and refreshed when less than min(60s, 20% of `expires_in`) remains (AppFolio currently
  issues 300-second tokens; the SDK always uses the `expires_in` it gets). Concurrent requests share one refresh.
- A `401 HTTP Token: Access denied.` invalidates the token; the SDK fetches a new one and retries once. A second
  401 throws `AuthenticationError` with a hint.
- Every client built from the same credential in a process shares one token and one rate limiter, including
  `withDatabase()` and `withOptions()` clients, and clients with their own `fetch` (a tracing wrapper, a per-request
  closure): AppFolio's limits are per credential. A refresh goes through the asking client's `fetch`. A different
  secret or `tokenStore` gets its own token. Each mock from `appfolio-sdk/testing` counts as its own server, so
  clients on different mocks share nothing. The first client's `rateLimit` options win.
- To share tokens across processes, pass a `tokenStore` (`{ get(key), set(key, token) }`), e.g. backed by Redis.
  Rarely worth it: tokens are cheap and short-lived.

## Basic Auth (deprecated; stops working 2027-03-01)

```ts
const legacy = new AppFolio({ auth: 'basic' }); // no APPFOLIO_DATABASE_ID: Basic credentials are per database
```

The SDK warns once per process with the days remaining; after the sunset the message explains why requests 401.
Migrate with `docs/recipes/oauth-migration.md`.

## Checking a credential

```sh
pnpm appfolio-sdk whoami    # auth mode, developer and database IDs, token expiry (never secrets)
pnpm appfolio-sdk doctor    # which endpoints this credential can reach (one cheap GET each)
```

## Scopes

Developer Space grants an OAuth credential **scopes by resource category** (not one per endpoint): "Notes" covers
every notes endpoint, "Photos" covers property and unit photos, and attachments have a scope per parent ("Owner
Attachments", "Work Order Attachments", …). Inside a scope, each field is disabled, read, read + update, or
read + update + create (or full access to the whole scope at once). New credentials start with nothing enabled. Endpoints the credential can't use answer `403` (`PermissionDeniedError`); fields it can't read are
simply missing from responses, which is why every response field is optional in the types. Writing a field the
credential can't update or create is expected to be rejected (exact error to be confirmed live). Give each app the
narrowest set: read-only keys for reporting, and disable sensitive fields (SSNs, birth dates, bank and tax numbers)
unless the app truly needs them. `appfolio-sdk doctor` shows what a credential can reach.

## Webhooks

Webhook signatures don't use your credentials: they're verified against AppFolio's public keys
(`createWebhookVerifier()` from `appfolio-sdk/webhooks`, or `appfolio.webhooks`).
