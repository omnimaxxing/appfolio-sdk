# Migrating from Basic Auth to OAuth

AppFolio's Basic Auth credentials **stop working on 2027-03-01**. OAuth 2.0 client credentials replace them. The SDK
uses OAuth by default; `auth: 'basic'` still works until the sunset and warns once per process.

## Checklist

1. **Create an OAuth credential** in Developer Space → API Credentials → OAuth → New API Credential.
   - One credential **per app**, with only the scopes that app needs (read-only where possible).
   - Allow it on each database the app uses (e.g. production and practice).
2. **Set the environment** (and delete the old Basic secret from it):
   ```
   APPFOLIO_CLIENT_ID=<new OAuth client id>
   APPFOLIO_CLIENT_SECRET=<new OAuth client secret>
   APPFOLIO_DEVELOPER_ID=<unchanged>
   APPFOLIO_DATABASE_ID=<database id>   # new: required for OAuth
   ```
3. **Remove `auth: 'basic'`** (and `APPFOLIO_AUTH=basic`) from your code and config.
4. **Check reach**: `pnpm appfolio-sdk doctor` lists every endpoint as reachable or `403 not entitled`. Endpoints that
   were 403 under Basic (e.g. `/leases`) may differ under the new scopes.
5. **Deploy, then delete the Basic credential** in Developer Space.

## What changes on the wire

| | Basic | OAuth |
|---|---|---|
| `Authorization` | `Basic base64(id:secret)` | `Bearer <token>` (fetched from `/oauth/token`, ~5 min) |
| `X-AppFolio-Developer-ID` | yes | yes |
| `X-AppFolio-Database-ID` | no (credential is per database) | yes |
| 401 body | `HTTP Basic: Access denied.` | `HTTP Token: Access denied.` (the SDK refreshes and retries once) |

Tokens are cached in memory and refreshed before expiry; concurrent requests share one refresh. Nothing in your
calling code changes.
