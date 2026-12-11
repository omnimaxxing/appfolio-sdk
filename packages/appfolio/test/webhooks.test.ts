import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { APIConnectionError, WebhookVerificationError } from '../src/core/errors.ts';
import { base64UrlDecode, base64UrlEncode } from '../src/webhooks/base64.ts';
import { createWebhookVerifier, isBatchEvent, resetWebhookKeyCache, type WebhookEvent } from '../src/webhooks/index.ts';
import { createWebhookTestKey, signWebhookPayload, type WebhookTestKey } from '../src/webhooks/sign.ts';
import { json, resetAll, testClient } from './helpers.ts';

const NOW = new Date('2026-06-01T12:00:00Z');
const event: WebhookEvent = {
  client_id: 'client-1',
  event_id: '3c9d1f6e-8a42-4b7d-9e15-2f6a0c4b8d71',
  topic: 'bills',
  event_type: 'update',
  resource_id: '7e2b4a90-1d3c-4f58-a6b7-9c0e2d4f6a13',
  event_timestamp: '2026-06-01T11:59:00Z',
  message_sent_at: '2026-06-01T11:59:30Z',
  database_id: 'db-1',
};

let key: WebhookTestKey;
let rotated: WebhookTestKey;
beforeAll(async () => {
  key = await createWebhookTestKey('kid-1');
  rotated = await createWebhookTestKey('kid-2');
});
beforeEach(() => {
  resetWebhookKeyCache();
  resetAll();
});

function jwksFetch(...sets: { keys: JsonWebKey[] }[]) {
  const fn = vi.fn(async (url: string | URL | Request) => {
    expect(String(url)).toBe('https://api.appfolio.com/.well-known/jwks.json');
    const index = Math.min(fn.mock.calls.length - 1, sets.length - 1);
    return json(sets[index]);
  });
  return fn;
}

async function reason(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.catch((e: unknown) => e);
  return error instanceof WebhookVerificationError ? error.reason : `not a WebhookVerificationError: ${String(error)}`;
}

describe('verify', () => {
  test('accepts an AppFolio-style signature (header.base64url(body)) and returns the event', async () => {
    const fetch = jwksFetch(key.jwks);
    const verifier = createWebhookVerifier({ fetch: fetch as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload(event, key);
    expect(await verifier.verify(body, signature, { now: NOW })).toEqual(event);
    // keys are cached
    await verifier.verify(new TextEncoder().encode(body), signature, { now: NOW });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('the header carries b64:false and crit, like AppFolio sample JWS headers', async () => {
    const { signature } = await signWebhookPayload(event, key);
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(signature.split('..')[0] as string)));
    expect(header).toEqual({ alg: 'PS256', kid: 'kid-1', crit: ['b64'], b64: false });
  });

  test('also accepts an RFC 7797 raw-body signature (in case AppFolio switches)', async () => {
    const verifier = createWebhookVerifier({ fetch: jwksFetch(key.jwks) as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload(event, key, { mode: 'raw' });
    expect(await verifier.verify(body, signature, { now: NOW })).toEqual(event);
  });

  test('batched events are typed and detected by batch_id', async () => {
    const batch = {
      batch_id: '5f8e7d6c-4b3a-4291-8f0e-1d2c3b4a5968',
      client_id: 'client-1',
      topic: 'work_orders',
      event_type: 'inventory_details_updated',
      resource_ids: ['r1', 'r2'],
      extras: { r1: [{ inventory_id: 'i1' }] },
      event_count: 3,
      database_id: 'db-1',
      message_sent_at: '2026-06-01T11:59:30Z',
      batch_window_start: '2026-06-01T11:59:25Z',
      batch_window_end: '2026-06-01T11:59:30Z',
    };
    const verifier = createWebhookVerifier({ fetch: jwksFetch(key.jwks) as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload(batch, key);
    const verified = await verifier.verify(body, signature, { now: NOW });
    expect(isBatchEvent(verified)).toBe(true);
    if (isBatchEvent(verified)) expect(verified.resource_ids).toEqual(['r1', 'r2']);
  });

  test('key rotation: an unknown kid triggers one JWKS refetch', async () => {
    const fetch = jwksFetch(key.jwks, { keys: [...key.jwks.keys, ...rotated.jwks.keys] });
    const verifier = createWebhookVerifier({ fetch: fetch as typeof globalThis.fetch });
    const first = await signWebhookPayload(event, key);
    await verifier.verify(first.body, first.signature, { now: NOW });
    const next = await signWebhookPayload(event, rotated);
    expect(await verifier.verify(next.body, next.signature, { now: NOW })).toEqual(event);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('unknown kids are throttled: random kids cannot make us hammer the JWKS endpoint', async () => {
    const fetch = jwksFetch(key.jwks);
    const verifier = createWebhookVerifier({ fetch: fetch as typeof globalThis.fetch });
    const forged = await signWebhookPayload(event, rotated);
    expect(await reason(verifier.verify(forged.body, forged.signature, { now: NOW }))).toBe('unknown_kid');
    expect(await reason(verifier.verify(forged.body, forged.signature, { now: NOW }))).toBe('unknown_kid');
    expect(fetch).toHaveBeenCalledTimes(2); // initial load + one refetch; the second unknown kid inside 60s doesn't refetch
  });

  test('reason codes: missing_header, malformed, bad_signature, stale', async () => {
    const verifier = createWebhookVerifier({ fetch: jwksFetch(key.jwks) as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload(event, key);
    const [header, sig] = signature.split('..') as [string, string];
    expect(await reason(verifier.verify(body, undefined))).toBe('missing_header');
    expect(await reason(verifier.verify(body, ''))).toBe('missing_header');
    expect(await reason(verifier.verify(body, `${header}.${sig}`))).toBe('malformed');
    expect(await reason(verifier.verify(body, `${header}.x.${sig}`))).toBe('malformed');
    expect(await reason(verifier.verify(body, `not!base64..${sig}`))).toBe('malformed');
    const hs256 = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', kid: 'kid-1' })));
    expect(await reason(verifier.verify(body, `${hs256}..${sig}`))).toBe('malformed');
    const noKid = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'PS256' })));
    expect(await reason(verifier.verify(body, `${noKid}..${sig}`))).toBe('malformed');
    expect(await reason(verifier.verify(body.replace('update', 'create'), signature, { now: NOW }))).toBe(
      'bad_signature',
    );
    expect(await reason(verifier.verify(JSON.stringify(JSON.parse(body), null, 2), signature, { now: NOW }))).toBe(
      'bad_signature',
    );
    expect(await reason(verifier.verify(body, signature, { now: new Date('2026-06-03T12:00:00Z') }))).toBe('stale');
    const lenient = createWebhookVerifier({
      fetch: jwksFetch(key.jwks) as typeof globalThis.fetch,
      maxAgeSeconds: Number.POSITIVE_INFINITY,
    });
    expect(await lenient.verify(body, signature, { now: new Date('2030-01-01T00:00:00Z') })).toEqual(event);
  });

  test('a JWKS outage is a connection error (answer 5xx so AppFolio retries), not a bad signature', async () => {
    const down = vi.fn(async () => json({ error: 'unavailable' }, 503));
    const verifier = createWebhookVerifier({ fetch: down as unknown as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload(event, key);
    const error = await verifier.verify(body, signature, { now: NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error).not.toBeInstanceOf(WebhookVerificationError);
    const offline = createWebhookVerifier({
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof globalThis.fetch,
    });
    expect(await offline.verify(body, signature, { now: NOW }).catch((e: unknown) => e)).toBeInstanceOf(
      APIConnectionError,
    );
  });

  test('a JWKS fetch that hangs times out as a connection error', async () => {
    // Real fetch rejects when its signal aborts; this one never answers otherwise.
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof globalThis.fetch;
    const verifier = createWebhookVerifier({ fetch: hanging, keyFetchTimeoutSeconds: 0.05 });
    const { body, signature } = await signWebhookPayload(event, key);
    const started = Date.now();
    const error = await verifier.verify(body, signature, { now: NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a validly signed body that is not JSON is malformed', async () => {
    const verifier = createWebhookVerifier({ fetch: jwksFetch(key.jwks) as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload('not json', key);
    expect(await reason(verifier.verify(body, signature, { now: NOW }))).toBe('malformed');
  });

  test('verifyRequest reads raw bytes and the X-JWS-Signature header', async () => {
    const verifier = createWebhookVerifier({ fetch: jwksFetch(key.jwks) as typeof globalThis.fetch });
    const { body, signature } = await signWebhookPayload({ ...event, resource_id: 'ünïcødé' }, key);
    const request = new Request('https://example.com/api/appfolio/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-JWS-Signature': signature },
      body,
    });
    expect(await verifier.verifyRequest(request, { now: NOW })).toMatchObject({ resource_id: 'ünïcødé' });
  });

  test('appfolio.webhooks uses the client fetch', async () => {
    const client = testClient(jwksFetch(key.jwks) as typeof globalThis.fetch);
    const { body, signature } = await signWebhookPayload(event, key);
    expect(await client.webhooks.verify(body, signature, { now: NOW })).toEqual(event);
  });
});

test('the webhook module imports nothing from node: (Edge-compatible)', () => {
  for (const file of ['index.ts', 'base64.ts', 'sign.ts']) {
    const source = readFileSync(join(import.meta.dirname, '../src/webhooks', file), 'utf8');
    expect(source).not.toMatch(/from 'node:|require\(/);
  }
});

test('base64url round-trips without padding', () => {
  const bytes = new Uint8Array([0, 255, 62, 63, 251, 239]);
  const encoded = base64UrlEncode(bytes);
  expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  expect([...base64UrlDecode(encoded)]).toEqual([...bytes]);
});
