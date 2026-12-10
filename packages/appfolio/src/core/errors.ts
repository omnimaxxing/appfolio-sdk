/**
 * Every error the SDK throws extends AppFolioError, so `instanceof` works for the whole tree.
 * Messages are one line: what happened, where, AppFolio's own words, and a hint.
 * `toJSON()` is safe to log: no headers, tokens, bodies or sensitive fields.
 */

export class AppFolioError extends Error {
  override name = 'AppFolioError';
}

/** Bad or missing configuration. Never retried. */
export class AppFolioConfigError extends AppFolioError {
  override name = 'AppFolioConfigError';
}

/** A list call is missing a filter AppFolio requires. Thrown before any network call. */
export class MissingFilterError extends AppFolioError {
  override name = 'MissingFilterError';
  readonly operation: string;
  readonly acceptedGroups: string[][];
  constructor(operation: string, acceptedGroups: string[][]) {
    const options = acceptedGroups.map((group) => group.join(' + ')).join(' | ');
    const sync = acceptedGroups.some((g) => g.length === 1 && g[0] === 'LastUpdatedAtFrom')
      ? ' For a full sync use { LastUpdatedAtFrom: AppFolio.EPOCH }.'
      : '';
    super(`${operation} needs filters: ${options}.${sync}`);
    this.operation = operation;
    this.acceptedGroups = acceptedGroups;
  }
}

export class APIConnectionError extends AppFolioError {
  override name = 'APIConnectionError';
  /** Attempts made, including retries. */
  attempts: number;
  constructor(message = 'Could not reach AppFolio.', options?: { cause?: unknown; attempts?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.attempts = options?.attempts ?? 1;
  }
}

export class APIConnectionTimeoutError extends APIConnectionError {
  override name = 'APIConnectionTimeoutError';
  constructor(message = 'The request to AppFolio timed out.') {
    super(message);
  }
}

/**
 * The caller aborted (their AbortSignal fired). `error.cause` is a DOMException named 'AbortError',
 * for code that checks `e.name === 'AbortError' || e.cause?.name === 'AbortError'`.
 */
export class APIUserAbortError extends AppFolioError {
  override name = 'APIUserAbortError';
  constructor(message = 'Request was aborted.') {
    super(message, { cause: new DOMException(message, 'AbortError') });
  }
}

export interface APIErrorInit {
  status: number;
  method: string;
  /** Path without the query string (filter values can carry personal data). */
  path: string;
  headers: Headers;
  body: unknown;
  attempts: number;
  hint: string | undefined;
  operation?: string | undefined;
}

/** AppFolio answered with an error status. */
export class APIError extends AppFolioError {
  override name = 'APIError';
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly requestId: string | undefined;
  readonly attempts: number;
  readonly hint: string | undefined;
  /** AppFolio's own message, from `{ message }`, `{ errors }` or a plain-text body. */
  readonly appfolioMessage: string | undefined;
  /** Individual messages when AppFolio returns a list of errors (common on 422). */
  readonly errors: string[];
  readonly operation: string | undefined;

  constructor(init: APIErrorInit) {
    const messages = extractMessages(init.body);
    const quoted = messages.length ? `: "${messages.join('; ')}"` : '';
    super(`AppFolio ${init.status} on ${init.method} ${init.path}${quoted}${init.hint ? ` — hint: ${init.hint}` : ''}`);
    this.status = init.status;
    this.method = init.method;
    this.path = init.path;
    this.headers = init.headers;
    this.body = init.body;
    this.requestId = init.headers.get('x-request-id') ?? undefined;
    this.attempts = init.attempts;
    this.hint = init.hint;
    this.appfolioMessage = messages.length ? messages.join('; ') : undefined;
    this.errors = messages;
    this.operation = init.operation;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      status: this.status,
      method: this.method,
      path: this.path,
      requestId: this.requestId,
      attempts: this.attempts,
      hint: this.hint,
      appfolioMessage: this.appfolioMessage,
      operation: this.operation,
    };
  }
}

export class BadRequestError extends APIError {
  override name = 'BadRequestError';
}
export class AuthenticationError extends APIError {
  override name = 'AuthenticationError';
}
export class PermissionDeniedError extends APIError {
  override name = 'PermissionDeniedError';
}
export class NotFoundError extends APIError {
  override name = 'NotFoundError';
}
export class ConflictError extends APIError {
  override name = 'ConflictError';
}
export class UnprocessableEntityError extends APIError {
  override name = 'UnprocessableEntityError';
}
/** The Idempotency-Key was used in the last 24h with a different body. */
export class IdempotencyKeyReuseError extends UnprocessableEntityError {
  override name = 'IdempotencyKeyReuseError';
}

export type RateLimitWindow = 'second' | 'minute' | 'hour' | 'gl_details' | 'jobs' | 'unknown';

/** Throttled by AppFolio (429), or a wait would exceed `maxRetryAfter`. */
export class RateLimitError extends APIError {
  override name = 'RateLimitError';
  /** Seconds until requests are allowed again. */
  readonly retryAfter: number | undefined;
  readonly resetsAt: Date | undefined;
  readonly window: RateLimitWindow;
  constructor(init: APIErrorInit & { retryAfter?: number | undefined; window?: RateLimitWindow }) {
    super(init);
    this.retryAfter = init.retryAfter;
    this.resetsAt = init.retryAfter === undefined ? undefined : new Date(Date.now() + init.retryAfter * 1000);
    this.window = init.window ?? 'unknown';
  }
  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      retryAfter: this.retryAfter,
      resetsAt: this.resetsAt?.toISOString(),
      window: this.window,
    };
  }
}

export class InternalServerError extends APIError {
  override name = 'InternalServerError';
}
export class ServiceUnavailableError extends InternalServerError {
  override name = 'ServiceUnavailableError';
}
/** 533: maintenance (9 PM–4 AM Pacific, usually < 5 min) or a locked resource. */
export class DataUnavailableError extends InternalServerError {
  override name = 'DataUnavailableError';
}
/** 701: the customer disabled this integration. */
export class IntegrationDisabledError extends APIError {
  override name = 'IntegrationDisabledError';
}

export class PaginationLoopError extends AppFolioError {
  override name = 'PaginationLoopError';
}

export class JobFailedError extends AppFolioError {
  override name = 'JobFailedError';
  readonly jobId: string;
  readonly errorMessage: string | undefined;
  constructor(jobId: string, errorMessage: string | undefined) {
    super(
      `AppFolio job ${jobId} failed${errorMessage ? `: "${errorMessage}"` : ''} — hint: AppFolio saves rows one at a time, so some may exist already. Check before resubmitting, or you may create duplicates.`,
    );
    this.jobId = jobId;
    this.errorMessage = errorMessage;
  }
}

export class JobTimeoutError extends AppFolioError {
  override name = 'JobTimeoutError';
  readonly jobId: string;
  constructor(jobId: string, timeoutMs: number) {
    super(
      `AppFolio job ${jobId} did not finish within ${Math.round(timeoutMs / 1000)}s. It may still be running: resume with appfolio.jobs.wait('${jobId}').`,
    );
    this.jobId = jobId;
  }
}

export class JobExpiredError extends AppFolioError {
  override name = 'JobExpiredError';
  readonly jobId: string;
  constructor(jobId: string, detail: string) {
    super(`AppFolio job ${jobId} returned no data: ${detail}`);
    this.jobId = jobId;
  }
}

export class ResponseValidationError extends AppFolioError {
  override name = 'ResponseValidationError';
  readonly operation: string;
  readonly problems: string[];
  constructor(operation: string, problems: string[]) {
    super(
      `Response from ${operation} does not match the spec: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` (+${problems.length - 5} more)` : ''}`,
    );
    this.operation = operation;
    this.problems = problems;
  }
}

export type WebhookFailureReason = 'missing_header' | 'malformed' | 'unknown_kid' | 'bad_signature' | 'stale';

export class WebhookVerificationError extends AppFolioError {
  override name = 'WebhookVerificationError';
  readonly reason: WebhookFailureReason;
  constructor(reason: WebhookFailureReason, message: string) {
    super(`Webhook verification failed (${reason}): ${message}`);
    this.reason = reason;
  }
}

/** Pulls human-readable messages out of AppFolio's varied error bodies. */
export function extractMessages(body: unknown): string[] {
  if (typeof body === 'string') return body.trim() ? [body.trim().slice(0, 500)] : [];
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) out.push(value.trim());
    else if (value && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
      out.push(String((value as { message: string }).message));
    }
  };
  if (Array.isArray(obj.errors)) obj.errors.forEach(add);
  else if (obj.errors && typeof obj.errors === 'object') {
    for (const [field, value] of Object.entries(obj.errors)) {
      for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string') out.push(`${field} ${v}`);
    }
  }
  add(obj.message);
  add(obj.error);
  return [...new Set(out)];
}

/** Picks the right APIError subclass for a status code and body. */
export function makeAPIError(
  init: APIErrorInit,
  extra: { retryAfter?: number; window?: RateLimitWindow } = {},
): APIError {
  const { status } = init;
  if (status === 400) return new BadRequestError(init);
  if (status === 401) return new AuthenticationError(init);
  if (status === 403) return new PermissionDeniedError(init);
  if (status === 404) return new NotFoundError(init);
  if (status === 409) return new ConflictError(init);
  if (status === 422) {
    const reuse = extractMessages(init.body).some((m) => /idempotency-key reuse/i.test(m));
    return reuse ? new IdempotencyKeyReuseError(init) : new UnprocessableEntityError(init);
  }
  if (status === 429) return new RateLimitError({ ...init, ...extra });
  if (status === 503) return new ServiceUnavailableError(init);
  if (status === 533) return new DataUnavailableError(init);
  if (status === 701) return new IntegrationDisabledError(init);
  if (status >= 500) return new InternalServerError(init);
  return new APIError(init);
}
