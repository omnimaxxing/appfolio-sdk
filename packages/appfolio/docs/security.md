# Security

## Credentials

- **One OAuth credential per app**, with the fewest scopes that app needs (read-only unless it writes). A leaked
  secret then can't touch everything, and AppFolio's audit trail shows which app did what.
- Secrets come only from constructor options or environment variables. The SDK never logs them, never puts them in
  error messages, and `error.toJSON()` contains none.
- Keep secrets in `.env.local` (gitignored) locally and in your platform's secret store in production.
- **Rotation**: create a new credential, deploy it, confirm with `appfolio-sdk doctor`, then delete the old one in
  Developer Space.
- **701 Invalid Credential** (`IntegrationDisabledError`) means the customer disabled your integration. Don't retry;
  contact them.

## Server only

The client refuses to run where `window` and `document` exist, unless you pass `dangerouslyAllowBrowser: true` (don't).
In Next.js, add `import 'server-only'` to the module that creates the client.

## Sensitive fields

`SocialSecurityNumber`, birth dates, bank account and routing numbers, taxpayer IDs and driver's license numbers are
**removed from responses by default** (including from `.withResponse().response`). Opt in per client with
`sensitiveFields: 'include'` only where needed. They're never logged in either mode. `redact(value)` masks them in
any object you want to log.

## Logging

Default level `warn` (set `logLevel` or `APPFOLIO_LOG=debug|info|warn|error|off`). Debug lines show method, path
and query, status, duration and attempt: never headers, tokens or bodies. Error messages omit the query string,
because filter values can be personal data. Hook payloads (`hooks.onRequest`, …) are sanitized the same way.

## Webhooks

Verify every webhook (`appfolio.webhooks.verifyRequest`) and discard failures. Only `PS256` signatures from
AppFolio's published keys are accepted. Dedupe on `event_id` / `batch_id`, and treat the payload as a hint: fetch
the record by ID.

## Writes

- Experiment against a **practice database** (`appfolio.withDatabase(practiceId)`), not production.
- Every write carries an Idempotency-Key, so automatic retries can't duplicate records; pass your own key on
  **creates** to make re-submissions safe too (not on updates or uploads: see `skill/SKILL.md`).

## Data

Never commit real AppFolio data. The mock (`appfolio-sdk/testing`) generates synthetic data for tests.
