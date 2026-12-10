/** Environment access, logging, hooks and abortable sleep. Web-standard APIs only. */
import { APIUserAbortError } from './errors.ts';

/** `process.env` when it exists (Node, Bun, Deno with compat, Next.js); `{}` on pure Edge runtimes. */
export function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const value = env?.[name];
  return value === undefined || value === '' ? undefined : value;
}

export function runtimeVersion(): string {
  const g = globalThis as {
    process?: { versions?: { node?: string; bun?: string } };
    Deno?: { version?: { deno?: string } };
  };
  if (g.process?.versions?.bun) return `bun/${g.process.versions.bun}`;
  if (g.Deno?.version?.deno) return `deno/${g.Deno.version.deno}`;
  if (g.process?.versions?.node) return `node/${g.process.versions.node}`;
  return 'edge';
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'off';

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, off: 100 };

/** Wraps a logger so calls below `level` are dropped. Messages are prefixed `[appfolio]`. */
export function levelLogger(base: Logger, level: LogLevel): Logger {
  const make =
    (method: keyof Logger) =>
    (message: string, data?: Record<string, unknown>): void => {
      if (LEVELS[method] < LEVELS[level]) return;
      if (data === undefined) base[method](`[appfolio] ${message}`);
      else base[method](`[appfolio] ${message}`, data);
    };
  return { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') };
}

export function parseLogLevel(value: string | undefined): LogLevel | undefined {
  return value && value in LEVELS ? (value as LogLevel) : undefined;
}

/** Hook payloads never contain headers, bodies, tokens or sensitive fields. */
export interface RequestInfo {
  operation: string;
  method: string;
  /** Path and query string (filters included). */
  url: string;
  attempt: number;
}
export interface ResponseInfo extends RequestInfo {
  status: number;
  durationMs: number;
  idempotentReplayed: boolean;
}
export interface RetryInfo extends RequestInfo {
  reason: string;
  status: number | undefined;
  delayMs: number;
}
export interface RateLimitWaitInfo {
  operation: string;
  waitMs: number;
  reason: 'window' | 'pause' | 'concurrency';
  window: string | undefined;
}
export interface DeprecationInfo {
  operation: string;
  message: string;
}

export interface Hooks {
  onRequest?: (info: RequestInfo) => void;
  onResponse?: (info: ResponseInfo) => void;
  onRetry?: (info: RetryInfo) => void;
  onRateLimitWait?: (info: RateLimitWaitInfo) => void;
  onDeprecation?: (info: DeprecationInfo) => void;
}

/** Calls a hook, never letting a hook's own error break the request. */
export function callHook<T>(hook: ((info: T) => void) | undefined, info: T, logger: Logger): void {
  if (!hook) return;
  try {
    hook(info);
  } catch (error) {
    logger.warn('a hook threw; ignoring', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Resolves after `ms`, or rejects with APIUserAbortError when `signal` aborts. */
/**
 * Marks a fetch as talking to its own server (the mock, test fakes): clients on differently marked fetches never
 * share tokens, rate limits or webhook keys. Unmarked fetches (the global fetch, wrappers around it) are one server,
 * AppFolio, so clients share by credential, as AppFolio's per-credential limits require.
 */
export const SERVER_TAG: unique symbol = Symbol.for('appfolio-sdk.server') as never;

/** The server marker of a fetch ('' for AppFolio itself). */
export function serverTag(fetchImpl: typeof fetch): string {
  const tag = (fetchImpl as unknown as Record<symbol, unknown>)[SERVER_TAG];
  return typeof tag === 'string' ? tag : '';
}

/** setTimeout's ceiling. Larger delays (and Infinity) fire after 1 ms in Node and browsers. */
export const MAX_TIMER_MS = 2_147_483_647;

/** A delay setTimeout can honor, or undefined for "no timer" (Infinity, or longer than ~24.8 days). */
export function timerDelay(ms: number): number | undefined {
  return Number.isFinite(ms) && ms <= MAX_TIMER_MS ? Math.max(0, ms) : undefined;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new APIUserAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new APIUserAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isServerRuntime(): boolean {
  return !('window' in globalThis && 'document' in globalThis);
}
