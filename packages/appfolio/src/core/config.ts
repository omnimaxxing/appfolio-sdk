/** Client options, environment defaults and validation. */
import type { TokenStore } from './auth.ts';
import { AppFolioConfigError } from './errors.ts';
import type { RateLimitOptions } from './rate-limiter.ts';
import { type Hooks, isServerRuntime, type Logger, type LogLevel, parseLogLevel, readEnv } from './runtime.ts';

export const DEFAULT_BASE_URL = 'https://api.appfolio.com/api/v0';
export const DEFAULT_TOKEN_URL = 'https://api.appfolio.com/oauth/token';

export interface ClientOptions {
  /** Default: `APPFOLIO_CLIENT_ID`. */
  clientId?: string | undefined;
  /** Default: `APPFOLIO_CLIENT_SECRET`. Never logged. */
  clientSecret?: string | undefined;
  /** Default: `APPFOLIO_DEVELOPER_ID`. Sent as `X-AppFolio-Developer-ID` on every request. */
  developerId?: string | undefined;
  /** Default: `APPFOLIO_DATABASE_ID`. Required for OAuth; sent as `X-AppFolio-Database-ID`. */
  databaseId?: string | undefined;
  /** `'oauth'` (default) or `'basic'` (deprecated; stops working 2027-03-01). Default: `APPFOLIO_AUTH` or `'oauth'`. */
  auth?: 'oauth' | 'basic' | undefined;
  /** Default: `APPFOLIO_BASE_URL` or `https://api.appfolio.com/api/v0`. */
  baseURL?: string | undefined;
  /** Default: `https://api.appfolio.com/oauth/token`. */
  tokenURL?: string | undefined;
  /** Per-attempt timeout in ms. Default 60,000. */
  timeout?: number | undefined;
  /** Retries after the first attempt. Default 3 (maintenance windows make 2 too few). */
  maxRetries?: number | undefined;
  /**
   * Longest `Retry-After` (or rate-limit wait) in seconds the SDK will sleep through. Beyond it the
   * call fails fast with RateLimitError. Default 60. Long-running syncs: `Infinity`.
   */
  maxRetryAfter?: number | undefined;
  /** Client-side limits, set below AppFolio's (8/s, 256/min, 4,096/h). */
  rateLimit?: RateLimitOptions | undefined;
  /** Multi-value filters longer than this are split into several requests. Default 300. */
  maxIdsPerRequest?: number | undefined;
  /** `'strip'` (default) removes SSNs, birth dates, bank and tax numbers from responses. */
  sensitiveFields?: 'strip' | 'include' | undefined;
  /** Validate responses against the spec's JSON Schema. `true` throws, `'warn'` logs. Default off. */
  strictResponses?: boolean | 'warn' | undefined;
  /** Default: `console`. */
  logger?: Logger | undefined;
  /** Default: `APPFOLIO_LOG` or `'warn'`. */
  logLevel?: LogLevel | undefined;
  hooks?: Hooks | undefined;
  /** Inject a fetch (tests, proxies, the mock server). Default: global fetch. */
  fetch?: typeof fetch | undefined;
  /** Extra RequestInit fields for every request, e.g. Next.js `{ next: { revalidate: 60 } }`. */
  fetchOptions?: Record<string, unknown> | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  /** Share OAuth tokens across processes. Default: in memory. */
  tokenStore?: TokenStore | undefined;
  /** This client holds API secrets. It refuses to run in a browser unless this is true. */
  dangerouslyAllowBrowser?: boolean | undefined;
}

export interface ResolvedConfig {
  clientId: string;
  clientSecret: string;
  developerId: string;
  databaseId: string | undefined;
  auth: 'oauth' | 'basic';
  baseURL: string;
  /** `https://api.appfolio.com`: `next_page_path` resolves against this, not baseURL. */
  origin: string;
  tokenURL: string;
  timeout: number;
  maxRetries: number;
  maxRetryAfter: number;
  rateLimit: RateLimitOptions | undefined;
  maxIdsPerRequest: number;
  sensitiveFields: 'strip' | 'include';
  strictResponses: boolean | 'warn';
  logger: Logger;
  logLevel: LogLevel;
  hooks: Hooks;
  fetch: typeof fetch;
  fetchOptions: Record<string, unknown>;
  defaultHeaders: Record<string, string>;
  tokenStore: TokenStore | undefined;
}

function nonNegative(name: string, value: number, allowInfinity = false): number {
  if (Number.isNaN(value) || value < 0 || (!allowInfinity && !Number.isFinite(value))) {
    throw new AppFolioConfigError(`${name} has to be zero or more (got ${value}).`);
  }
  return value;
}

export function resolveConfig(options: ClientOptions): ResolvedConfig {
  if (!options.dangerouslyAllowBrowser && !isServerRuntime()) {
    throw new AppFolioConfigError(
      'This client holds API secrets and must run on the server. Import it only from server code (add `import "server-only"` in Next.js), or pass dangerouslyAllowBrowser: true if you really mean it.',
    );
  }
  const envAuth = readEnv('APPFOLIO_AUTH');
  const auth = options.auth ?? (envAuth === 'basic' || envAuth === 'oauth' ? envAuth : 'oauth');
  if (auth !== 'oauth' && auth !== 'basic')
    throw new AppFolioConfigError(`auth must be 'oauth' or 'basic', got '${String(auth)}'.`);
  const clientId = options.clientId ?? readEnv('APPFOLIO_CLIENT_ID');
  const clientSecret = options.clientSecret ?? readEnv('APPFOLIO_CLIENT_SECRET');
  const developerId = options.developerId ?? readEnv('APPFOLIO_DEVELOPER_ID');
  const databaseId = options.databaseId ?? readEnv('APPFOLIO_DATABASE_ID');

  const missing: string[] = [];
  if (!clientId) missing.push('APPFOLIO_CLIENT_ID (or clientId)');
  if (!clientSecret) missing.push('APPFOLIO_CLIENT_SECRET (or clientSecret)');
  if (!developerId) missing.push('APPFOLIO_DEVELOPER_ID (or developerId)');
  if (auth === 'oauth' && !databaseId) missing.push('APPFOLIO_DATABASE_ID (or databaseId; required for OAuth)');
  if (missing.length) throw new AppFolioConfigError(`Missing AppFolio configuration: ${missing.join(', ')}.`);

  const baseURL = (options.baseURL ?? readEnv('APPFOLIO_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  let origin: string;
  try {
    origin = new URL(baseURL).origin;
  } catch {
    throw new AppFolioConfigError(`baseURL is not a valid URL: ${baseURL}`);
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as typeof fetch | undefined);
  if (!fetchImpl) throw new AppFolioConfigError('No fetch available. Use Node 20+ or pass a fetch implementation.');
  const logLevel = options.logLevel ?? parseLogLevel(readEnv('APPFOLIO_LOG')) ?? 'warn';
  const maxIds = options.maxIdsPerRequest ?? 300;
  if (!Number.isInteger(maxIds) || maxIds < 1)
    throw new AppFolioConfigError('maxIdsPerRequest must be a positive integer.');

  return {
    clientId: clientId as string,
    clientSecret: clientSecret as string,
    developerId: developerId as string,
    databaseId,
    auth,
    baseURL,
    origin,
    tokenURL: options.tokenURL ?? DEFAULT_TOKEN_URL,
    timeout: nonNegative('timeout', options.timeout ?? 60_000),
    maxRetries: Math.floor(nonNegative('maxRetries', options.maxRetries ?? 3)),
    maxRetryAfter: nonNegative('maxRetryAfter', options.maxRetryAfter ?? 60, true),
    rateLimit: options.rateLimit,
    maxIdsPerRequest: maxIds,
    sensitiveFields: options.sensitiveFields ?? 'strip',
    strictResponses: options.strictResponses ?? false,
    logger: options.logger ?? console,
    logLevel,
    hooks: options.hooks ?? {},
    fetch: fetchImpl,
    fetchOptions: options.fetchOptions ?? {},
    defaultHeaders: options.defaultHeaders ?? {},
    tokenStore: options.tokenStore,
  };
}
