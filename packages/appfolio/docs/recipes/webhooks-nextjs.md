# Webhooks in a Next.js route handler

```ts
// app/api/appfolio/webhook/route.ts
import { AppFolio, isBatchEvent } from 'appfolio-sdk';
import { appfolio } from '@/lib/appfolio';

export async function POST(request: Request) {
  let event;
  try {
    event = await appfolio.webhooks.verifyRequest(request); // reads the raw body
  } catch (error) {
    if (error instanceof AppFolio.WebhookVerificationError) return new Response('invalid signature', { status: 401 });
    throw error;
  }

  // AppFolio occasionally delivers twice: dedupe.
  const deliveryId = isBatchEvent(event) ? event.batch_id : event.event_id;
  if (await db.seenWebhook(deliveryId)) return new Response('ok');

  const ids = isBatchEvent(event) ? event.resource_ids : [event.resource_id];
  const client = appfolio.withDatabase(event.database_id);
  if (event.topic === 'bills') {
    for await (const bill of client.bills.list({ filters: { Id: ids, IncludeHidden: true, ApprovalStatus: 'All' } })) {
      await db.upsertBill(bill);
    }
  }
  await db.markWebhookSeen(deliveryId);
  return new Response('ok');
}
```

## Rules

- **Verify the raw body.** `verifyRequest(request)` reads the bytes. Don't call `request.json()` first, and don't
  verify `JSON.stringify(parsed)`: re-serialized JSON won't verify.
- **Your outage isn't a bad signature.** If AppFolio's signing keys can't be fetched, verification throws
  `APIConnectionError` (not `WebhookVerificationError`); let it become a 500 so AppFolio retries the delivery.
- **Discard anything that fails verification** (`WebhookVerificationError.reason` is `missing_header`, `malformed`,
  `unknown_kid`, `bad_signature` or `stale`).
- **One URL receives everything.** AppFolio allows a single listener URL per developer account, for every topic and
  database you subscribe to: route on `event.topic` and `event.database_id`, and ignore topics you don't handle.
- **Payloads carry IDs only.** Fetch current data by `resource_id`; `destroy` events mean the record is gone.
- **Batched webhooks** (opt-in) carry `batch_id`, `resource_ids[]` and `extras` instead of `event_id` and
  `resource_id`. `isBatchEvent()` tells them apart.
- **Answer quickly.** Do slow work in a queue if needed.

## Receivers without API credentials

```ts
import { createWebhookVerifier } from 'appfolio-sdk/webhooks';
const webhooks = createWebhookVerifier(); // fetches AppFolio's public keys; no client ID/secret needed
```

Signatures use RSASSA-PSS SHA-256 with keys from `https://api.appfolio.com/.well-known/jwks.json`, verified with
WebCrypto, so this works on the Node and Edge runtimes.
