/**
 * The request pipeline:
 *   build request → check required filters → chunk oversized ID filters → PATCH queue
 *   → rate limiter → auth headers → Idempotency-Key → fetch (timeout + abort)
 *   → classify → retry? → parse → strip sensitive fields → optional strict validation
 */
import { APIPromise, type APIResponse, Page, PagePromise } from './api-promise.ts';
import { basicAuthHeader, type TokenManager, warnBasicAuth } from './auth.ts';
import {
  newIdempotencyKey,
  type SerialQueue,
  serializeBody,
  stripPaths,
  toFormData,
  validateIdempotencyKey,
} from './body.ts';
import type { ResolvedConfig } from './config.ts';
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AppFolioError,
  AuthenticationError,
  extractMessages,
  makeAPIError,
  PaginationLoopError,
  ResponseValidationError,
} from './errors.ts';
import { findHint } from './hints.ts';
import type { JobPoller } from './jobs.ts';
import type { OperationMeta } from './operation.ts';
import {
  buildQuery,
  checkRequiredFilters,
  chunkFilters,
  type Filters,
  fillPath,
  normalizeFilters,
  resolvePageSize,
} from './query.ts';
import { type RateLimiter, windowFromRetryAfter } from './rate-limiter.ts';
import { decideRetry } from './retry.ts';
import { callHook, type Logger, levelLogger, runtimeVersion, sleep, timerDelay } from './runtime.ts';
import { validateSchema } from './validate.ts';
import { VERSION } from './version.ts';

/** Per-call options, accepted as the last argument of every method. */
export interface RequestOptions {
  signal?: AbortSignal | undefined;
  /** Per-attempt timeout in ms. */
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  /** Seconds. See ClientOptions.maxRetryAfter. */
  maxRetryAfter?: number | undefined;
  /**
   * POST/PATCH/PUT only. Defaults to a fresh key per call, reused across that call's retries.
   * Derive one from your own record ID (e.g. `invoice-${id}`) to make re-submission within 24h safe.
   */
  idempotencyKey?: string | undefined;
  headers?: Record<string, string> | undefined;
  fetchOptions?: Record<string, unknown> | undefined;
}

export interface CallInput {
  pathArgs?: readonly string[];
  filters?: Filters | undefined;
  page?: { size?: number | undefined } | undefined;
  body?: unknown;
}

export interface SharedState {
  tokens: TokenManager | undefined;
  limiter: RateLimiter;
  patches: SerialQueue;
  /** One job poller per database. */
  jobPollers: Map<string, JobPoller>;
}

interface Sent {
  response: Response;
  body: unknown;
  attempts: number;
}

const deprecationWarned = new Set<string>();
let schemasModule: Promise<Record<string, Record<string, unknown>>> | undefined;
const strictWarned = new Set<string>();

function parseBody(text: string, response: Response): unknown {
  if (!text) return undefined;
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

export class Transport {
  readonly config: ResolvedConfig;
  readonly shared: SharedState;
  readonly logger: Logger;

  constructor(config: ResolvedConfig, shared: SharedState) {
    this.config = config;
    this.shared = shared;
    this.logger = levelLogger(config.logger, config.logLevel);
    if (config.auth === 'basic') warnBasicAuth(this.logger);
  }

  /** A non-list operation. Resolves to the response body (or its `data` for single-record GETs). */
  request<T>(meta: OperationMeta, input: CallInput, options: RequestOptions = {}): APIPromise<T> {
    return new APIPromise(this.run<T>(meta, input, options));
  }

  /** A list operation: auto-paging, ID chunking, loop guard. */
  list<T>(meta: OperationMeta, input: CallInput, options: RequestOptions = {}): PagePromise<T> {
    const first = (async () => {
      this.warnIfDeprecated(meta);
      const filters = normalizeFilters(input.filters, meta);
      checkRequiredFilters(filters, meta);
      const pageSize = resolvePageSize(input.page, meta);
      const path = fillPath(meta, input.pathArgs ?? []);
      const urls = chunkFilters(filters, this.config.maxIdsPerRequest).map((chunk) => {
        const query = buildQuery(chunk, pageSize);
        return `${this.config.baseURL}${path}${query ? `?${query}` : ''}`;
      });
      return this.fetchPage<T>(meta, urls, 0, urls[0] as string, new Set(), options);
    })();
    return new PagePromise(first);
  }

  private async fetchPage<T>(
    meta: OperationMeta,
    urls: string[],
    chunk: number,
    url: string,
    seen: Set<string>,
    options: RequestOptions,
  ): Promise<Page<T>> {
    const sent = await this.send(meta, 'GET', url, undefined, options, undefined);
    const body = sent.body as unknown;
    let items: unknown[];
    let nextPath: string | null = null;
    if (Array.isArray(body)) items = body;
    else if (body && typeof body === 'object') {
      const obj = body as { data?: unknown; results?: unknown; next_page_path?: unknown };
      const data = obj.data ?? obj.results;
      items = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : [];
      nextPath = typeof obj.next_page_path === 'string' && obj.next_page_path ? obj.next_page_path : null;
    } else {
      throw new AppFolioError(`appfolio.${meta.resource}.${meta.name}() got an unexpected response shape.`);
    }
    for (const item of items) await this.postProcess(meta, item);
    let next: (() => Promise<Page<T>>) | undefined;
    if (nextPath) {
      if (seen.has(nextPath)) {
        throw new PaginationLoopError(`AppFolio returned the same next_page_path twice (${nextPath.split('?')[0]}).`);
      }
      // The paths on *this* chain of pages (a copy, never shared): traversing a list again, or calling
      // getNextPage() twice on one page, must not look like a loop.
      const chain = new Set(seen).add(nextPath);
      const nextUrl = /^https?:\/\//.test(nextPath) ? nextPath : `${this.config.origin}${nextPath}`;
      next = () => this.fetchPage<T>(meta, urls, chunk, nextUrl, chain, options);
    } else if (chunk + 1 < urls.length) {
      next = () => this.fetchPage<T>(meta, urls, chunk + 1, urls[chunk + 1] as string, new Set(), options);
    }
    let response: Response | undefined;
    return new Page(items as T[], nextPath, () => (response ??= rebuild(sent)), next);
  }

  private async run<T>(meta: OperationMeta, input: CallInput, options: RequestOptions): Promise<APIResponse<T>> {
    this.warnIfDeprecated(meta);
    const path = fillPath(meta, input.pathArgs ?? []);
    let url = `${this.config.baseURL}${path}`;
    if (input.filters) {
      const query = buildQuery(normalizeFilters(input.filters, meta), undefined);
      if (query) url += `?${query}`;
    }
    let body: BodyInit | undefined;
    let contentType: string | undefined;
    if (input.body !== undefined) {
      if (meta.multipart) {
        // Encode once, with the platform's encoder: every retry of this call then sends the same bytes and boundary
        // with the same Idempotency-Key, so AppFolio can replay instead of rejecting a "different" body.
        const encoded = new Response(toFormData(input.body as Record<string, unknown>, meta));
        body = new Uint8Array(await encoded.arrayBuffer());
        contentType = encoded.headers.get('content-type') ?? undefined;
      } else {
        body = JSON.stringify(serializeBody(input.body, meta));
        contentType = 'application/json';
      }
    }
    const key = meta.idempotent
      ? options.idempotencyKey !== undefined
        ? validateIdempotencyKey(options.idempotencyKey)
        : newIdempotencyKey()
      : undefined;
    const exec = () => this.send(meta, meta.method, url, body, options, key, contentType);
    const sent =
      meta.method === 'PATCH'
        ? await this.shared.patches.run(`${this.config.origin}|${this.config.databaseId ?? ''}:${path}`, exec)
        : await exec();
    let data = sent.body as unknown;
    if (meta.unwrapData && data && typeof data === 'object' && 'data' in data) data = (data as { data: unknown }).data;
    await this.postProcess(meta, data);
    return {
      data: data as T,
      response: rebuild(sent),
      requestId: sent.response.headers.get('x-request-id') ?? undefined,
      idempotentReplayed: sent.response.headers.get('idempotent-replayed') === 'true',
      attempts: sent.attempts,
    };
  }

  private async postProcess(meta: OperationMeta, record: unknown): Promise<void> {
    if (!record || typeof record !== 'object') return;
    if (this.config.sensitiveFields === 'strip' && meta.sensitive?.length) stripPaths(record, meta.sensitive);
    if (this.config.strictResponses && meta.responseType) {
      schemasModule ??= import('../generated/schemas.ts').then((m) => m.schemas);
      const schema = (await schemasModule)[meta.responseType];
      if (!schema) return;
      const problems = validateSchema(schema, record);
      if (!problems.length) return;
      const operation = `appfolio.${meta.resource}.${meta.name}()`;
      if (this.config.strictResponses === true) throw new ResponseValidationError(operation, problems);
      if (!strictWarned.has(meta.id)) {
        strictWarned.add(meta.id);
        this.logger.warn(`${operation} response differs from the spec`, { problems: problems.slice(0, 10) });
      }
    }
  }

  private warnIfDeprecated(meta: OperationMeta): void {
    if (!meta.deprecated || deprecationWarned.has(meta.id)) return;
    deprecationWarned.add(meta.id);
    const message = `appfolio.${meta.resource}.${meta.name}() is deprecated by AppFolio. ${meta.deprecated}`;
    this.logger.warn(message);
    callHook(this.config.hooks.onDeprecation, { operation: `${meta.resource}.${meta.name}`, message }, this.logger);
  }

  private async headers(key: string | undefined, contentType: string | undefined, options: RequestOptions) {
    const { config } = this;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': `appfolio-sdk/${VERSION} (${runtimeVersion()})`,
      ...config.defaultHeaders,
    };
    let token: string | undefined;
    if (config.auth === 'oauth') {
      token = await (this.shared.tokens as TokenManager).getToken(config.fetch, options.signal);
      headers.Authorization = `Bearer ${token}`;
      headers['X-AppFolio-Database-ID'] = config.databaseId as string;
    } else {
      headers.Authorization = basicAuthHeader(config.clientId, config.clientSecret);
    }
    headers['X-AppFolio-Developer-ID'] = config.developerId;
    if (contentType) headers['Content-Type'] = contentType;
    if (key) headers['Idempotency-Key'] = key;
    Object.assign(headers, options.headers);
    return { headers, token };
  }

  /** One logical request with retries. */
  private async send(
    meta: OperationMeta,
    method: string,
    url: string,
    body: BodyInit | undefined,
    options: RequestOptions,
    idempotencyKey: string | undefined,
    contentType?: string,
  ): Promise<Sent> {
    const { config, shared, logger } = this;
    const maxRetries = options.maxRetries ?? config.maxRetries;
    const maxWaitMs = (options.maxRetryAfter ?? config.maxRetryAfter) * 1000;
    const timeout = options.timeout ?? config.timeout;
    const parsed = new URL(url);
    const pathOnly = parsed.pathname.replace(/^\/api\/v0/, '');
    const shown = `${pathOnly}${parsed.search}`;
    const operation = `${meta.resource}.${meta.name}`;
    let attempts = 0;
    let retries = 0;
    let refreshedAuth = false;
    for (;;) {
      attempts++;
      const info = { operation, method, url: shown, attempt: attempts };
      const release = await shared.limiter.acquire({
        operation: meta.id,
        method,
        path: pathOnly,
        rateClass: meta.rateClass,
        concurrency: meta.concurrency,
        maxWaitMs,
        signal: options.signal,
        onWait: (wait) => {
          logger.debug(`waiting ${wait.waitMs}ms for ${wait.reason}${wait.window ? ` (${wait.window})` : ''}`, {
            operation,
          });
          callHook(config.hooks.onRateLimitWait, wait, logger);
        },
      });
      const started = Date.now();
      let response: Response;
      let text: string;
      let token: string | undefined;
      try {
        const built = await this.headers(idempotencyKey, contentType, options);
        token = built.token;
        callHook(config.hooks.onRequest, info, logger);
        ({ response, text } = await this.fetchOnce(url, method, built.headers, body, timeout, options));
      } catch (error) {
        release();
        if (error instanceof APIUserAbortError || error instanceof AuthenticationError) throw error;
        const isTimeout = error instanceof APIConnectionTimeoutError;
        const isServer = error instanceof APIError && error.status >= 500;
        if (error instanceof APIError && !isServer) throw error;
        const decision = decideRetry({ error: isTimeout ? 'timeout' : 'network' }, retries);
        if (retries >= maxRetries) {
          if (error instanceof AppFolioError) throw Object.assign(error, { attempts });
          throw new APIConnectionError(
            `Could not reach AppFolio after ${attempts} attempt(s): ${String((error as Error)?.message ?? error)}`,
            { cause: error, attempts },
          );
        }
        retries++;
        const delayMs = decision.delayMs ?? 0;
        logger.debug(`retrying ${method} ${shown} after ${decision.reason} in ${delayMs}ms`);
        callHook(
          config.hooks.onRetry,
          { ...info, reason: decision.reason ?? 'network', status: undefined, delayMs },
          logger,
        );
        await sleep(delayMs, options.signal);
        continue;
      }
      release();
      const replayed = response.headers.get('idempotent-replayed') === 'true';
      const durationMs = Date.now() - started;
      logger.debug(
        `${method} ${shown} → ${response.status} in ${durationMs}ms (attempt ${attempts}${replayed ? ', replayed' : ''})`,
      );
      callHook(
        config.hooks.onResponse,
        { ...info, status: response.status, durationMs, idempotentReplayed: replayed },
        logger,
      );
      const parsedBody = parseBody(text, response);
      if (response.ok) return { response, body: parsedBody, attempts };

      const { status } = response;
      if (status === 401 && config.auth === 'oauth' && !refreshedAuth && token) {
        refreshedAuth = true;
        shared.tokens?.invalidate(token);
        continue;
      }
      const decision = decideRetry({ status, headers: response.headers }, retries);
      const retryAfterSeconds =
        decision.fromServer && decision.delayMs !== undefined ? decision.delayMs / 1000 : undefined;
      if (status === 429 && decision.delayMs !== undefined) shared.limiter.pause(decision.delayMs);
      const tooLong = decision.fromServer && (decision.delayMs ?? 0) > maxWaitMs;
      if (!decision.retry || retries >= maxRetries || tooLong) {
        throw makeAPIError(
          {
            status,
            method,
            path: pathOnly,
            headers: response.headers,
            body: parsedBody,
            attempts,
            operation,
            hint: findHint({
              status,
              message: extractMessages(parsedBody).join('; '),
              path: pathOnly,
              method,
              databaseId: config.databaseId,
              resource: meta.resource,
            }),
          },
          status === 429
            ? {
                ...(retryAfterSeconds === undefined ? {} : { retryAfter: retryAfterSeconds }),
                window: windowFromRetryAfter(retryAfterSeconds),
              }
            : {},
        );
      }
      retries++;
      const delayMs = decision.delayMs ?? 0;
      logger.debug(`retrying ${method} ${shown} after ${status} in ${delayMs}ms`);
      callHook(config.hooks.onRetry, { ...info, reason: decision.reason ?? String(status), status, delayMs }, logger);
      // A 429 paused the limiter; the next acquire() waits for it.
      if (status !== 429) await sleep(delayMs, options.signal);
    }
  }

  private async fetchOnce(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: BodyInit | undefined,
    timeout: number,
    options: RequestOptions,
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const delay = timerDelay(timeout); // Infinity: no timeout
    const timer =
      delay === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, delay);
    const onAbort = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const fetchOptions = { ...this.config.fetchOptions, ...options.fetchOptions };
    const init: RequestInit & Record<string, unknown> = {
      ...('next' in fetchOptions || 'cache' in fetchOptions ? {} : { cache: 'no-store' as const }),
      ...fetchOptions,
      method,
      headers,
      signal: controller.signal,
    };
    if (body !== undefined) init.body = body;
    try {
      const response = await this.config.fetch(url, init);
      const text = await response.text();
      return { response, text };
    } catch (error) {
      if (options.signal?.aborted) throw new APIUserAbortError();
      if (timedOut) throw new APIConnectionTimeoutError(`AppFolio did not answer within ${timeout}ms.`);
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** The SDK reads each body once; callers get an equivalent fresh Response. */
function rebuild(sent: Sent): Response {
  const { response } = sent;
  const text = sent.body === undefined ? null : typeof sent.body === 'string' ? sent.body : JSON.stringify(sent.body);
  const status = response.status;
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : text, { status, statusText: response.statusText, headers: response.headers });
}

/** @internal for tests */
export function resetTransportState(): void {
  deprecationWarned.clear();
  strictWarned.clear();
}
