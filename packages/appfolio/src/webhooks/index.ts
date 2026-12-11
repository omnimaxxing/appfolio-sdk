/**
 * Webhook signature verification. WebCrypto only: runs on Node 20+, Edge, Bun, Deno.
 *
 * AppFolio sends `X-JWS-Signature: <base64url(header)>..<base64url(signature)>` (a detached JWS).
 * The signing input is `<base64url(header)>.<base64url(raw body)>`, signed with RSASSA-PSS SHA-256
 * (salt length 32), as AppFolio's own example code does, even though the header carries `b64: false`.
 * Keys come from https://api.appfolio.com/.well-known/jwks.json.
 *
 *   // app/api/appfolio/webhook/route.ts
 *   const event = await appfolio.webhooks.verifyRequest(request); // throws WebhookVerificationError
 */
import { APIConnectionError, WebhookVerificationError } from '../core/errors.ts';
import { serverTag } from '../core/runtime.ts';
import { base64UrlDecode, base64UrlEncode } from './base64.ts';

export const DEFAULT_JWKS_URL = 'https://api.appfolio.com/.well-known/jwks.json';

/**
 * Webhook topics AppFolio documents (spec 2026-12-09). New topics arrive as plain strings: Developer Space also
 * offers "Resident Service Details", whose wire name isn't documented yet.
 */
export type WebhookTopic =
  | 'bills'
  | 'charges'
  | 'connected_databases'
  | 'delinquent_charges'
  | 'gl_accounts'
  | 'gl_details'
  | 'inventories'
  | 'journal_entries'
  | 'leads'
  | 'leases'
  | 'owners'
  | 'owner_groups'
  | 'pending_charge_batches'
  | 'properties'
  | 'property_groups'
  | 'recurring_charges'
  | 'rental_applications'
  | 'tenants'
  | 'units'
  | 'vendors'
  | 'work_orders'
  | (string & {});

export type WebhookEventType =
  | 'create'
  | 'update'
  | 'destroy'
  | 'inventory_details_created'
  | 'inventory_details_updated'
  | 'inventory_details_destroyed'
  | (string & {});

/** One event. Dedupe on `event_id`: AppFolio occasionally delivers twice. */
export interface WebhookEvent {
  /** Your API client ID for this customer. */
  client_id: string;
  event_id: string;
  topic: WebhookTopic;
  event_type: WebhookEventType;
  /** The record that changed. Fetch it for current data (e.g. `appfolio.bills.retrieve(resource_id)`). */
  resource_id: string;
  /** `YYYY-MM-DDTHH:mm:ssZ`: when the event happened. */
  event_timestamp: string;
  /** `YYYY-MM-DDTHH:mm:ssZ`: when AppFolio sent this notification. */
  message_sent_at: string;
  /** Which database the event came from (use with `appfolio.withDatabase(database_id)`). */
  database_id: string;
  /** Side information on some events, e.g. `{ inventory_id }` for work-order inventory events. */
  extra?: Record<string, unknown>;
}

/** Several events of one topic, database and type (opt-in batching). Dedupe on `batch_id`. */
export interface WebhookBatchEvent {
  batch_id: string;
  client_id: string;
  topic: WebhookTopic;
  event_type: WebhookEventType;
  /** Deduplicated: each resource appears once. */
  resource_ids: string[];
  /** Sparse map: resource_id → every distinct `extra` object for it, in arrival order. */
  extras?: Record<string, Record<string, unknown>[]>;
  /** May exceed `resource_ids.length` when a resource changed several times in the window. */
  event_count: number;
  database_id: string;
  message_sent_at: string;
  batch_window_start: string;
  batch_window_end: string;
}

export type AnyWebhookEvent = WebhookEvent | WebhookBatchEvent;

export function isBatchEvent(event: AnyWebhookEvent): event is WebhookBatchEvent {
  return 'batch_id' in event && typeof event.batch_id === 'string';
}

export interface WebhookVerifierOptions {
  /** Default: AppFolio's JWKS URL. */
  jwksURL?: string;
  fetch?: typeof fetch;
  /** How long fetched keys are trusted before a refresh, in seconds. Default 3,600. */
  keyCacheSeconds?: number;
  /** Give up fetching AppFolio's signing keys after this many seconds (an `APIConnectionError`). Default 10. */
  keyFetchTimeoutSeconds?: number;
  /**
   * Reject events whose `message_sent_at` is older than this, in seconds. Default 86,400 (24h):
   * payloads only carry IDs and receivers re-fetch data, so the main replay defence is deduping
   * on `event_id` / `batch_id`. `Infinity` disables the check.
   */
  maxAgeSeconds?: number;
}

export interface VerifyOptions {
  /** Clock for the staleness check (tests). */
  now?: Date;
}

interface CachedKeys {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastRefetch: number;
}

/** Unknown-kid refetches are throttled so random kids can't make us hammer AppFolio's JWKS. */
const REFETCH_MIN_INTERVAL_MS = 60_000;
// Per server (see SERVER_TAG) and JWKS URL: a mock-backed verifier must never fill the production URL's cache.
let keyCaches = new Map<string, Map<string, CachedKeys>>();
const encoder = new TextEncoder();

async function importKeys(jwks: unknown): Promise<Map<string, CryptoKey>> {
  const keys = new Map<string, CryptoKey>();
  const list = (jwks as { keys?: unknown })?.keys;
  if (!Array.isArray(list)) return keys;
  for (const jwk of list as JsonWebKey[] & { kid?: string }[]) {
    const kid = (jwk as { kid?: unknown }).kid;
    if (typeof kid !== 'string' || jwk.kty !== 'RSA') continue;
    if (jwk.alg !== undefined && jwk.alg !== 'PS256') continue;
    try {
      const { kid: _kid, use: _use, key_ops: _ops, ...material } = jwk as JsonWebKey & { kid?: string };
      keys.set(
        kid,
        await crypto.subtle.importKey(
          'jwk',
          { ...material, alg: 'PS256' },
          { name: 'RSA-PSS', hash: 'SHA-256' },
          false,
          ['verify'],
        ),
      );
    } catch {
      // Skip keys WebCrypto can't import.
    }
  }
  return keys;
}

function fail(reason: ConstructorParameters<typeof WebhookVerificationError>[0], message: string): never {
  throw new WebhookVerificationError(reason, message);
}

/** A verifier that needs no API credentials: webhook receivers don't call the API. */
export function createWebhookVerifier(options: WebhookVerifierOptions = {}) {
  const jwksURL = options.jwksURL ?? DEFAULT_JWKS_URL;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  let keyCache = keyCaches.get(serverTag(fetchImpl));
  if (!keyCache) {
    keyCache = new Map();
    keyCaches.set(serverTag(fetchImpl), keyCache);
  }
  const cache = keyCache;
  const ttl = (options.keyCacheSeconds ?? 3600) * 1000;
  const maxAge = (options.maxAgeSeconds ?? 86_400) * 1000;
  const keyFetchTimeout = (options.keyFetchTimeoutSeconds ?? 10) * 1000;

  async function load(force: boolean): Promise<CachedKeys> {
    const cached = cache.get(jwksURL);
    const now = Date.now();
    if (cached && !force && now - cached.fetchedAt < ttl) return cached;
    if (cached && force && now - cached.lastRefetch < REFETCH_MIN_INTERVAL_MS) return cached;
    let response: Response;
    let jwks: unknown;
    try {
      // The timeout covers the body too: a hung key fetch must not hang the webhook handler.
      response = await fetchImpl(jwksURL, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(keyFetchTimeout),
      });
      if (response.ok) jwks = await response.json();
    } catch (error) {
      if (cached) return cached;
      // Our outage, not a bad signature: answer 5xx so AppFolio retries the delivery.
      throw new APIConnectionError(
        "Could not fetch AppFolio's webhook signing keys. Respond with a 5xx so AppFolio retries.",
        {
          cause: error,
        },
      );
    }
    if (!response.ok) {
      if (cached) return cached;
      throw new APIConnectionError(
        `AppFolio's JWKS endpoint answered ${response.status}. Respond with a 5xx so AppFolio retries the delivery.`,
      );
    }
    // Only forced (unknown-kid) refetches start the throttle window; a routine load doesn't.
    const entry = {
      keys: await importKeys(jwks),
      fetchedAt: now,
      lastRefetch: force ? now : (cached?.lastRefetch ?? 0),
    };
    cache.set(jwksURL, entry);
    return entry;
  }

  async function keyFor(kid: string): Promise<CryptoKey> {
    let entry = await load(false);
    let key = entry.keys.get(kid);
    if (!key) {
      entry = await load(true); // key rotation: refetch once
      key = entry.keys.get(kid);
    }
    if (!key) fail('unknown_kid', `No AppFolio signing key with kid "${kid}".`);
    return key;
  }

  /**
   * Verifies a webhook and returns the parsed event. Pass the **raw** body exactly as received
   * (`await request.text()` or the bytes); re-serialized JSON will not verify.
   *
   * Throws `WebhookVerificationError` when the webhook is not genuine (answer 401 and drop it), or
   * `APIConnectionError` when AppFolio's signing keys can't be fetched (answer 5xx so AppFolio retries).
   */
  async function verify(
    rawBody: string | Uint8Array,
    signatureHeader: string | null | undefined,
    verifyOptions: VerifyOptions = {},
  ): Promise<AnyWebhookEvent> {
    if (!signatureHeader) fail('missing_header', 'The X-JWS-Signature header is missing.');
    const parts = signatureHeader.trim().split('.');
    if (parts.length !== 3 || parts[1] !== '' || !parts[0] || !parts[2]) {
      fail('malformed', 'X-JWS-Signature must look like <header>..<signature> (a detached JWS).');
    }
    const [encodedHeader, , encodedSignature] = parts as [string, string, string];
    let header: { alg?: unknown; kid?: unknown };
    let signature: Uint8Array;
    try {
      header = JSON.parse(new TextDecoder().decode(base64UrlDecode(encodedHeader)));
      signature = base64UrlDecode(encodedSignature);
    } catch {
      fail('malformed', 'The JWS header or signature is not valid base64url/JSON.');
    }
    if (header?.alg !== 'PS256')
      fail('malformed', `Unexpected JWS alg ${JSON.stringify(header?.alg)}; AppFolio signs with PS256.`);
    if (typeof header.kid !== 'string' || !header.kid) fail('malformed', 'The JWS header has no kid.');

    const body = typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
    const key = await keyFor(header.kid);
    const algorithm = { name: 'RSA-PSS', saltLength: 32 };
    const sig = signature as Uint8Array<ArrayBuffer>;
    // AppFolio's documented signing input: header '.' base64url(body).
    let valid = await crypto.subtle.verify(
      algorithm,
      key,
      sig,
      encoder.encode(`${encodedHeader}.${base64UrlEncode(body)}`),
    );
    if (!valid) {
      // RFC 7797 reading of `b64: false` (raw body). Not what AppFolio does today; kept so a switch
      // on their side doesn't break receivers. Equally safe: both need AppFolio's private key.
      const prefix = encoder.encode(`${encodedHeader}.`);
      const input = new Uint8Array(prefix.length + body.length);
      input.set(prefix);
      input.set(body, prefix.length);
      valid = await crypto.subtle.verify(algorithm, key, sig, input);
    }
    if (!valid)
      fail('bad_signature', 'The signature does not match the body. Make sure you pass the raw request body.');

    let event: AnyWebhookEvent;
    try {
      event = JSON.parse(new TextDecoder().decode(body)) as AnyWebhookEvent;
    } catch {
      fail('malformed', 'The signed body is not JSON.');
    }
    if (!event || typeof event !== 'object' || typeof event.topic !== 'string')
      fail('malformed', 'The body is not an AppFolio webhook event.');
    if (Number.isFinite(maxAge) && typeof event.message_sent_at === 'string') {
      const sent = Date.parse(event.message_sent_at);
      const now = (verifyOptions.now ?? new Date()).getTime();
      if (!Number.isNaN(sent) && now - sent > maxAge) {
        fail('stale', `message_sent_at ${event.message_sent_at} is older than ${Math.round(maxAge / 1000)}s.`);
      }
    }
    return event;
  }

  /** Verifies a Fetch API Request (Next.js route handlers, Edge). Reads the body as raw bytes. */
  async function verifyRequest(request: Request, verifyOptions: VerifyOptions = {}): Promise<AnyWebhookEvent> {
    const body = new Uint8Array(await request.arrayBuffer());
    return verify(body, request.headers.get('x-jws-signature'), verifyOptions);
  }

  return { verify, verifyRequest };
}

export type WebhookVerifier = ReturnType<typeof createWebhookVerifier>;

/** @internal for tests */
export function resetWebhookKeyCache(): void {
  keyCaches = new Map();
}

export { WebhookVerificationError };
