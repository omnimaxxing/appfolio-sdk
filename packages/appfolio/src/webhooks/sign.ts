/**
 * Signs webhook payloads the way AppFolio does, with a key you generate. For tests and the mock
 * server only: AppFolio's real private key is never available to you.
 */
import { base64UrlEncode } from './base64.ts';

export interface WebhookTestKey {
  kid: string;
  privateKey: CryptoKey;
  /** Serve this from your fake JWKS endpoint. */
  jwks: { keys: JsonWebKey[] };
}

export async function createWebhookTestKey(kid = 'test-key'): Promise<WebhookTestKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    kid,
    privateKey: pair.privateKey,
    jwks: { keys: [{ ...publicJwk, kid, alg: 'PS256', use: 'sig' } as JsonWebKey] },
  };
}

/**
 * Returns `{ body, signature }`: send `body` as the request body and `signature` as the
 * `X-JWS-Signature` header. `mode: 'raw'` signs per RFC 7797 instead of AppFolio's base64url input.
 */
export async function signWebhookPayload(
  payload: unknown,
  key: WebhookTestKey,
  options: { mode?: 'base64url' | 'raw' } = {},
): Promise<{ body: string; signature: string }> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const encoder = new TextEncoder();
  const header = base64UrlEncode(
    encoder.encode(JSON.stringify({ alg: 'PS256', kid: key.kid, crit: ['b64'], b64: false })),
  );
  const payloadPart = options.mode === 'raw' ? body : base64UrlEncode(encoder.encode(body));
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 },
    key.privateKey,
    encoder.encode(`${header}.${payloadPart}`),
  );
  return { body, signature: `${header}..${base64UrlEncode(new Uint8Array(signature))}` };
}
