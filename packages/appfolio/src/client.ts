import { sharedTokenManager } from './core/auth.ts';
import { SerialQueue } from './core/body.ts';
import { type ClientOptions, type ResolvedConfig, resolveConfig } from './core/config.ts';
import * as Errors from './core/errors.ts';
import { Job, JobPoller } from './core/jobs.ts';
import { EPOCH } from './core/query.ts';
import { type RateLimitStatus, sharedRateLimiter } from './core/rate-limiter.ts';
import type { ClientCore } from './core/resource.ts';
import { type SharedState, Transport } from './core/transport.ts';
import { VERSION } from './core/version.ts';
import { SPEC_VERSION } from './generated/meta.ts';
import { operations } from './generated/operations.ts';
import type { JobRecord } from './generated/types/jobs.ts';
import { createWebhookVerifier, type WebhookVerifier } from './webhooks/index.ts';

/**
 * The hand-written half of the client: configuration, shared state, derived clients and statics.
 * The public `AppFolio` class (src/generated/client.ts) extends it with every resource.
 */
export class AppFolioCore implements ClientCore {
  static readonly VERSION = VERSION;
  /** The AppFolio spec snapshot this SDK was generated from. */
  static readonly SPEC_VERSION = SPEC_VERSION;
  /** `1970-01-01T00:00:00Z`: pass as `LastUpdatedAtFrom` for a full sync. */
  static readonly EPOCH = EPOCH;

  static readonly AppFolioError = Errors.AppFolioError;
  static readonly AppFolioConfigError = Errors.AppFolioConfigError;
  static readonly MissingFilterError = Errors.MissingFilterError;
  static readonly APIError = Errors.APIError;
  static readonly APIConnectionError = Errors.APIConnectionError;
  static readonly APIConnectionTimeoutError = Errors.APIConnectionTimeoutError;
  static readonly APIUserAbortError = Errors.APIUserAbortError;
  static readonly BadRequestError = Errors.BadRequestError;
  static readonly AuthenticationError = Errors.AuthenticationError;
  static readonly PermissionDeniedError = Errors.PermissionDeniedError;
  static readonly NotFoundError = Errors.NotFoundError;
  static readonly ConflictError = Errors.ConflictError;
  static readonly UnprocessableEntityError = Errors.UnprocessableEntityError;
  static readonly IdempotencyKeyReuseError = Errors.IdempotencyKeyReuseError;
  static readonly RateLimitError = Errors.RateLimitError;
  static readonly InternalServerError = Errors.InternalServerError;
  static readonly ServiceUnavailableError = Errors.ServiceUnavailableError;
  static readonly DataUnavailableError = Errors.DataUnavailableError;
  static readonly IntegrationDisabledError = Errors.IntegrationDisabledError;
  static readonly PaginationLoopError = Errors.PaginationLoopError;
  static readonly JobFailedError = Errors.JobFailedError;
  static readonly JobTimeoutError = Errors.JobTimeoutError;
  static readonly JobExpiredError = Errors.JobExpiredError;
  static readonly ResponseValidationError = Errors.ResponseValidationError;
  static readonly WebhookVerificationError = Errors.WebhookVerificationError;

  /** @internal */
  readonly _transport: Transport;
  readonly #options: ClientOptions;

  /** Client-side rate limiter state for this credential. */
  readonly rateLimit: { status(): RateLimitStatus };

  /**
   * Webhook signature verification. In a route handler:
   * `const event = await appfolio.webhooks.verifyRequest(request);`
   * Receivers that don't call the API can use `createWebhookVerifier()` from 'appfolio-sdk/webhooks'.
   */
  readonly webhooks: WebhookVerifier;

  constructor(options: ClientOptions = {}) {
    this.#options = options;
    const config = resolveConfig(options);
    this._transport = new Transport(config, createSharedState(config));
    const limiter = this._transport.shared.limiter;
    this.rateLimit = { status: () => limiter.status() };
    this.webhooks = createWebhookVerifier({ fetch: this._transport.config.fetch });
  }

  /** The resolved database ID (OAuth), if any. */
  get databaseId(): string | undefined {
    return this._transport.config.databaseId;
  }

  /** The auth mode in use. */
  get auth(): 'oauth' | 'basic' {
    return this._transport.config.auth;
  }

  /**
   * A client for another database (e.g. your practice database) using the same credential.
   * Shares the token cache and rate limiter: AppFolio's limits are per credential.
   */
  withDatabase(databaseId: string): this {
    return this.derive({ databaseId });
  }

  /** A client with some options changed (e.g. `{ maxRetries: 0, timeout: 10_000 }`), sharing state. */
  withOptions(options: Partial<ClientOptions>): this {
    return this.derive(options);
  }

  // Sharing comes from the process-wide registries (createSharedState): a derived client with the same credential
  // and fetch gets the same token and limiter; one with a new fetch, secret or token store gets its own.
  private derive(changes: Partial<ClientOptions>): this {
    const Ctor = this.constructor as new (options: ClientOptions) => this;
    return new Ctor({ ...this.#options, ...changes });
  }

  /** @internal The job poller for this client's database (jobs belong to a database). */
  _jobPoller(): JobPoller {
    const key = this.databaseId ?? '';
    const pollers = this._transport.shared.jobPollers;
    let poller = pollers.get(key);
    if (!poller) {
      const transport = this._transport;
      poller = new JobPoller((ids) =>
        // Polls sit through long Retry-Afters (maintenance, hourly cap); each wait() has its own timeout.
        transport
          .list<JobRecord>(operations.getjobs, { filters: { Id: ids } }, { maxRetryAfter: Number.POSITIVE_INFINITY })
          .toArray(),
      );
      pollers.set(key, poller);
    }
    return poller;
  }

  /** @internal */
  _job(id: string, submittedAt?: Date): Job {
    const transport = this._transport;
    return new Job(
      this._jobPoller(),
      (jobId) => transport.list<JobRecord>(operations.getjobs, { filters: { Id: jobId } }).first(),
      id,
      submittedAt,
    );
  }
}

// PATCHes to one record conflict on AppFolio's side whichever client sends them: one queue per process
// (keys include the origin and database).
const patchQueue = new SerialQueue();
// Job pollers belong to a credential's token (or limiter, for Basic) and a database.
const jobPollerRegistry = new WeakMap<object, Map<string, JobPoller>>();

function createSharedState(config: ResolvedConfig): SharedState {
  const tokens =
    config.auth === 'oauth'
      ? sharedTokenManager({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          tokenURL: config.tokenURL,
          fetch: config.fetch,
          store: config.tokenStore,
          timeout: config.timeout,
        })
      : undefined;
  const limiter = sharedRateLimiter(`${config.origin}|${config.clientId}`, config.rateLimit, config.fetch);
  const owner = tokens ?? limiter;
  let jobPollers = jobPollerRegistry.get(owner);
  if (!jobPollers) {
    jobPollers = new Map();
    jobPollerRegistry.set(owner, jobPollers);
  }
  return { tokens, limiter, patches: patchQueue, jobPollers };
}
