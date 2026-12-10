/**
 * OAuth 2.0 client credentials (default) and deprecated Basic Auth.
 *
 * One TokenManager per (token URL, client ID) in the process, shared by every client built from the
 * same credentials, including `withDatabase()` clients: AppFolio issues one token per credential and
 * the database is chosen per request by `X-AppFolio-Database-ID`.
 */
import { APIConnectionError, APIUserAbortError, AuthenticationError, makeAPIError } from './errors.ts';
import { type Logger, serverTag, timerDelay } from './runtime.ts';

export interface CachedToken {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Seconds, as AppFolio returned it. */
  expiresIn: number;
}

/** Share tokens across processes (e.g. serverless instances). Optional: tokens live ~5 minutes. */
export interface TokenStore {
  get(key: string): CachedToken | undefined | Promise<CachedToken | undefined>;
  set(key: string, token: CachedToken): void | Promise<void>;
}

export interface TokenManagerOptions {
  clientId: string;
  clientSecret: string;
  tokenURL: string;
  fetch: typeof fetch;
  store?: TokenStore | undefined;
  /** Give up on the token endpoint after this many ms (the client's request timeout). Default 60,000. */
  timeout?: number | undefined;
}

export const BASIC_SUNSET = Date.UTC(2027, 2, 1);

export class TokenManager {
  private cached: CachedToken | undefined;
  private inFlight: Promise<CachedToken> | undefined;
  /** The last token AppFolio rejected with a 401: never served again, even if a token store still has it. */
  private rejected: string | undefined;
  private readonly options: TokenManagerOptions;

  constructor(options: TokenManagerOptions) {
    this.options = options;
  }

  private get key(): string {
    return `appfolio-token:${this.options.clientId}`;
  }

  /** Refresh when less than min(60s, 20% of the lifetime) remains. */
  static needsRefresh(token: CachedToken | undefined, now = Date.now()): boolean {
    if (!token) return true;
    const margin = Math.min(60_000, token.expiresIn * 1000 * 0.2);
    return token.expiresAt - now <= margin;
  }

  /**
   * A valid token. A refresh goes through `fetchImpl` (the asking client's fetch; all reach the same server).
   * `signal` releases this caller only; the shared (single-flight) refresh keeps going for others.
   */
  async getToken(fetchImpl: typeof fetch = this.options.fetch, signal?: AbortSignal): Promise<string> {
    if (TokenManager.needsRefresh(this.cached) && this.options.store) {
      const stored = await this.options.store.get(this.key);
      if (stored && stored.accessToken !== this.rejected && !TokenManager.needsRefresh(stored)) this.cached = stored;
    }
    if (!TokenManager.needsRefresh(this.cached)) return (this.cached as CachedToken).accessToken;
    // Single flight: concurrent callers share one token request.
    this.inFlight ??= this.fetchToken(fetchImpl).finally(() => {
      this.inFlight = undefined;
    });
    return (await abortable(this.inFlight, signal)).accessToken;
  }

  /** Forget `token` (after a 401) so the next call fetches a fresh one. */
  invalidate(token: string): void {
    this.rejected = token;
    if (this.cached?.accessToken === token) this.cached = undefined;
  }

  private async fetchToken(fetchImpl: typeof fetch): Promise<CachedToken> {
    const { clientId, clientSecret, tokenURL } = this.options;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });
    const timeout = this.options.timeout ?? 60_000;
    const delay = timerDelay(timeout);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Race the timer rather than trusting the fetch to honor its signal (custom fetches may not).
    const timedOut = new Promise<never>((_, reject) => {
      if (delay === undefined) return;
      timer = setTimeout(() => {
        controller.abort();
        reject(new APIConnectionError(`The AppFolio token endpoint did not answer within ${timeout}ms.`));
      }, delay);
    });
    let response: Response;
    let text: string;
    try {
      response = await Promise.race([
        fetchImpl(tokenURL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: body.toString(),
          cache: 'no-store',
          signal: controller.signal,
        }),
        timedOut,
      ]);
      text = await Promise.race([response.text(), timedOut]);
    } catch (error) {
      if (error instanceof APIConnectionError) throw error;
      throw new APIConnectionError('Could not reach the AppFolio token endpoint.', { cause: error });
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // keep text
    }
    const path = new URL(tokenURL).pathname;
    if (!response.ok) {
      const init = {
        status: response.status,
        method: 'POST',
        path,
        headers: response.headers,
        body: json,
        attempts: 1,
      };
      if (response.status >= 400 && response.status < 500) {
        throw new AuthenticationError({
          ...init,
          hint: 'The token endpoint rejected the client credentials. Check APPFOLIO_CLIENT_ID and APPFOLIO_CLIENT_SECRET, and that the OAuth credential still exists in Developer Space.',
        });
      }
      throw makeAPIError({ ...init, hint: 'The AppFolio token endpoint failed; retried automatically.' });
    }
    const data = json as { access_token?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== 'string') {
      throw new AuthenticationError({
        status: response.status,
        method: 'POST',
        path,
        headers: response.headers,
        body: undefined,
        attempts: 1,
        hint: 'The token endpoint answered without an access_token.',
      });
    }
    const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 300;
    const token = { accessToken: data.access_token, expiresIn, expiresAt: Date.now() + expiresIn * 1000 };
    this.cached = token;
    await this.options.store?.set(this.key, token);
    return token;
  }
}

/** `promise`, or an APIUserAbortError as soon as `signal` aborts (the promise itself keeps running). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new APIUserAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new APIUserAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function basicAuthHeader(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
}

let basicWarned = false;

/** One warning per process: days left before Basic Auth stops working, or that it already has. */
export function warnBasicAuth(logger: Logger, now = Date.now()): void {
  if (basicWarned) return;
  basicWarned = true;
  const days = Math.ceil((BASIC_SUNSET - now) / 86_400_000);
  if (days > 0) {
    logger.warn(
      `auth: 'basic' is deprecated and stops working on 2027-03-01 (${days} day${days === 1 ? '' : 's'} left). Switch to OAuth: docs/recipes/oauth-migration.md`,
    );
  } else {
    logger.error(
      "auth: 'basic' stopped working on 2027-03-01, which is why AppFolio answers 401. Create an OAuth credential and use auth: 'oauth'.",
    );
  }
}

// Keyed by the credential (token URL, client ID, secret), the token store and the server (see SERVER_TAG). The manager
// never holds on to a client's fetch: each refresh uses the asking client's own. A rotated secret is a new credential.
let tokenManagers = new Map<string, TokenManager>();
const storeIds = new WeakMap<TokenStore, number>();
let nextStoreId = 1;

function storeKey(store: TokenStore | undefined): string {
  if (!store) return '-';
  let id = storeIds.get(store);
  if (id === undefined) {
    id = nextStoreId++;
    storeIds.set(store, id);
  }
  return String(id);
}

/**
 * One TokenManager per credential, token store and server in the process. Clients share it whatever fetch function
 * they use (wrappers, per-request closures), except fetches marked as a different server (the mock).
 */
export function sharedTokenManager(options: TokenManagerOptions): TokenManager {
  const key = [
    options.tokenURL,
    options.clientId,
    options.clientSecret,
    storeKey(options.store),
    serverTag(options.fetch),
  ].join('\u0000');
  let manager = tokenManagers.get(key);
  if (!manager) {
    manager = new TokenManager(options);
    tokenManagers.set(key, manager);
  }
  return manager;
}

/** @internal for tests */
export function resetAuthState(): void {
  basicWarned = false;
  tokenManagers = new Map();
}
