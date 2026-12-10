/** Base class for the generated resources. Resources stay thin: behavior lives in the transport. */
import { APIPromise } from './api-promise.ts';
import { AppFolioConfigError, AppFolioError, NotFoundError } from './errors.ts';
import type { Job, JobPoller, JobResult, JobWaitOptions } from './jobs.ts';
import type { OperationMeta } from './operation.ts';
import type { Filters } from './query.ts';
import type { CallInput, RequestOptions, Transport } from './transport.ts';

/** What a resource needs from its client. */
export interface ClientCore {
  readonly _transport: Transport;
  _job(id: string, submittedAt?: Date): Job;
  _jobPoller(): JobPoller;
}

export abstract class APIResource {
  protected readonly _client: ClientCore;

  constructor(client: ClientCore) {
    this._client = client;
  }

  protected _list<T>(
    meta: OperationMeta,
    params: { filters?: unknown; page?: { size?: number | undefined } | undefined } | undefined,
    options: RequestOptions | undefined,
    pathArgs: readonly string[] = [],
  ) {
    return this._client._transport.list<T>(
      meta,
      { pathArgs, filters: params?.filters as Filters | undefined, page: params?.page },
      options,
    );
  }

  protected _request<T>(meta: OperationMeta, input: CallInput, options: RequestOptions | undefined): APIPromise<T> {
    return this._client._transport.request<T>(meta, input, options);
  }

  /** `retrieve(id)` for endpoints without a single-record GET: list with `filters[<filter>]=id`. */
  protected _retrieveVia<T>(
    meta: OperationMeta,
    filter: string,
    id: string,
    extraFilters: Record<string, unknown>,
    options: RequestOptions | undefined,
  ): APIPromise<T> {
    const result = (async () => {
      if (typeof id !== 'string' || id === '' || id.includes(',')) {
        throw new AppFolioConfigError(`appfolio.${meta.resource}.retrieve() needs one ID string.`);
      }
      const pages = this._client._transport.list<T>(
        meta,
        { filters: { ...extraFilters, [filter]: id } as Filters },
        options,
      );
      for await (const page of pages.pages()) {
        // Match on Id rather than trusting the filter: if AppFolio ever ignored it, data[0] would be
        // some other record. A lone row without an Id field (not granted) is accepted as the match.
        const rows = page.data as Record<string, unknown>[];
        const match =
          rows.find((row) => row?.Id === id) ?? (rows.length === 1 && !('Id' in (rows[0] ?? {})) ? rows[0] : undefined);
        if (match) {
          return {
            data: match as T,
            response: page.response,
            requestId: page.response.headers.get('x-request-id') ?? undefined,
            idempotentReplayed: false,
            attempts: 1,
          };
        }
      }
      throw new NotFoundError({
        status: 404,
        method: 'GET',
        path: meta.path,
        headers: new Headers(),
        body: undefined,
        attempts: 1,
        operation: `${meta.resource}.retrieve`,
        hint: `No ${meta.resource} record has ${filter} ${id}. It may have been deleted, or your credential may not see it.`,
      });
    })();
    return new APIPromise(result);
  }

  /** Async bulk operations: `202 { JobId }` → a Job handle. */
  protected _async(meta: OperationMeta, input: CallInput, options: RequestOptions | undefined): APIPromise<Job> {
    return this._request<{ JobId?: string }>(meta, input, options)._map((data) => {
      if (!data?.JobId) {
        throw new AppFolioError(`appfolio.${meta.resource}.${meta.name}() returned no JobId.`);
      }
      return this._client._job(data.JobId, new Date());
    });
  }
}

/** Hand-written helpers on `appfolio.jobs`, mixed into the generated Jobs resource. */
export abstract class JobsResourceBase extends APIResource {
  /**
   * Wait for a job by ID, e.g. one you stored before a restart. Polls GET /jobs (batched with every
   * other waiting job, 5 requests per 15 seconds) until it finishes.
   *
   * @example
   * const { succeeded, failed } = await appfolio.jobs.wait(storedJobId);
   */
  wait(jobId: string, options?: JobWaitOptions): Promise<JobResult> {
    // AppFolio answers 422 to a non-UUID ID, and polls are batched: one typo would fail every other wait's poll.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
      return Promise.reject(new AppFolioConfigError(`appfolio.jobs.wait(): "${jobId}" is not a job ID (a UUID).`));
    }
    return this._client._job(jobId).wait(options);
  }
}
