/**
 * Async bulk jobs. Bulk endpoints answer `202 { JobId }`; results arrive via GET /jobs.
 *
 *   const job = await appfolio.charges.bulkCreateAsync({ data: rows });
 *   await saveJobId(job.id);                       // results are deleted after 7 days
 *   const { succeeded, failed } = await job.wait();
 *
 * One JobPoller per client (database) batches every waiting job into one `GET /jobs?filters[Id]=a,b,c`
 * per tick, so many concurrent jobs still respect the 5-requests-per-15-seconds limit.
 */
import type { JobRecord } from '../generated/types/jobs.ts';
import {
  APIUserAbortError,
  AppFolioConfigError,
  AuthenticationError,
  BadRequestError,
  IntegrationDisabledError,
  JobExpiredError,
  JobFailedError,
  JobTimeoutError,
  PermissionDeniedError,
  UnprocessableEntityError,
} from './errors.ts';
import { sleep, timerDelay } from './runtime.ts';

export type JobResultRecord = JobRecord.Result;
export type JobStatus = NonNullable<JobRecord['Status']>;

export interface JobResult<R = JobResultRecord> {
  id: string;
  status: 'finished';
  /** Every per-record outcome, in request order. */
  records: R[];
  succeeded: R[];
  failed: { record: R; errors: string[]; error: string }[];
  counts: { total: number; succeeded: number; failed: number };
}

export interface JobWaitOptions {
  /** Milliseconds between polls. Default 3,000 (the poller uses the smallest interval any waiter asks for). */
  pollInterval?: number;
  /** Give up after this many milliseconds. Default 15 minutes. */
  timeout?: number;
  signal?: AbortSignal;
  /** Called with each status AppFolio reports. */
  onProgress?: (job: JobRecord) => void;
  /** Reject when any record failed (default false: read `failed` instead). */
  throwOnFailures?: boolean;
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Consecutive empty polls before an ID we don't know the age of is declared expired. */
const EMPTY_POLLS_BEFORE_EXPIRED = 3;
const BATCH_WINDOW_MS = 10;

/** Errors that polling again can't fix. 400/422 are final because a rejected batch is re-polled ID by ID. */
function isFatal(error: unknown): boolean {
  return (
    error instanceof BadRequestError ||
    error instanceof UnprocessableEntityError ||
    error instanceof AuthenticationError ||
    error instanceof PermissionDeniedError ||
    error instanceof IntegrationDisabledError ||
    error instanceof AppFolioConfigError ||
    error instanceof APIUserAbortError
  );
}

type Listener = (record: JobRecord | undefined, error?: unknown) => void;

export class JobPoller {
  private readonly listeners = new Map<string, Set<{ listener: Listener; interval: number }>>();
  private running = false;
  private readonly fetchJobs: (ids: string[]) => Promise<JobRecord[]>;

  constructor(fetchJobs: (ids: string[]) => Promise<JobRecord[]>) {
    this.fetchJobs = fetchJobs;
  }

  /** Receive this job's record on every tick until unsubscribed. */
  subscribe(id: string, interval: number, listener: Listener): () => void {
    const entry = { listener, interval };
    const set = this.listeners.get(id) ?? new Set();
    set.add(entry);
    this.listeners.set(id, set);
    if (!this.running) this.loop().catch(() => undefined); // listeners are isolated; nothing should reach here
    return () => {
      set.delete(entry);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  get activeJobs(): number {
    return this.listeners.size;
  }

  private async loop(): Promise<void> {
    this.running = true;
    try {
      // A short window so waits started together share the first request.
      await sleep(BATCH_WINDOW_MS);
      while (this.listeners.size) {
        const ids = [...this.listeners.keys()];
        let records: JobRecord[] = [];
        let error: unknown;
        const errors = new Map<string, unknown>();
        try {
          records = await this.fetchJobs(ids);
        } catch (e) {
          error = e;
          // One bad ID makes AppFolio reject the whole batch (400/422): poll each ID alone so only its wait fails.
          if (ids.length > 1 && (e instanceof BadRequestError || e instanceof UnprocessableEntityError)) {
            error = undefined;
            for (const id of ids) {
              try {
                records.push(...(await this.fetchJobs([id])));
              } catch (single) {
                errors.set(id, single);
              }
            }
          }
        }
        const byId = new Map(records.map((r) => [r.Id, r]));
        for (const id of ids) {
          for (const { listener } of [...(this.listeners.get(id) ?? [])]) {
            try {
              listener(byId.get(id), errors.get(id) ?? error);
            } catch {
              // A listener's own failure is its wait's business (see Job.wait); it must not stop the others.
            }
          }
        }
        if (!this.listeners.size) break;
        const interval = Math.min(...[...this.listeners.values()].flatMap((set) => [...set].map((e) => e.interval)));
        await sleep(interval);
      }
    } finally {
      this.running = false;
    }
  }
}

export function summarizeJob<
  R extends { successful?: boolean | null | undefined; errors?: string[] | null | undefined },
>(id: string, records: R[]): JobResult<R> {
  const succeeded = records.filter((r) => r.successful === true);
  const failed = records
    .filter((r) => r.successful !== true)
    .map((record) => ({
      record,
      errors: record.errors ?? [],
      error: (record.errors ?? []).join('; ') || 'Unknown error',
    }));
  return {
    id,
    status: 'finished',
    records,
    succeeded,
    failed,
    counts: { total: records.length, succeeded: succeeded.length, failed: failed.length },
  };
}

/** A handle on one async bulk job. Store `job.id`: AppFolio deletes results after 7 days. */
export class Job<R = JobResultRecord> {
  readonly id: string;
  /** When we submitted it (undefined for a job resumed from a stored ID). */
  readonly submittedAt: Date | undefined;
  readonly #poller: JobPoller;
  readonly #fetchOne: (id: string) => Promise<JobRecord | undefined>;

  constructor(
    poller: JobPoller,
    fetchOne: (id: string) => Promise<JobRecord | undefined>,
    id: string,
    submittedAt?: Date,
  ) {
    this.#poller = poller;
    this.#fetchOne = fetchOne;
    this.id = id;
    this.submittedAt = submittedAt;
  }

  /** One poll: the job's current record, or undefined when AppFolio returns nothing for the ID. */
  status(): Promise<JobRecord | undefined> {
    return this.#fetchOne(this.id);
  }

  /**
   * Polls until the job finishes. Resolves with succeeded and failed records; `finished` does not
   * mean every record succeeded. Rejects with JobFailedError (status `failed`), JobTimeoutError or
   * JobExpiredError.
   */
  wait(options: JobWaitOptions = {}): Promise<JobResult<R>> {
    const { pollInterval = 3_000, timeout = 15 * 60_000, signal, onProgress, throwOnFailures = false } = options;
    const id = this.id;
    const submittedAt = this.submittedAt;
    return new Promise((resolve, reject) => {
      let empty = 0;
      let done = false;
      let lastError: unknown;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        unsubscribe();
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new APIUserAbortError()));
      const delay = timerDelay(timeout); // Infinity: no timeout
      const timer =
        delay === undefined
          ? undefined
          : setTimeout(
              () =>
                finish(() =>
                  reject(Object.assign(new JobTimeoutError(id, timeout), lastError ? { cause: lastError } : {})),
                ),
              delay,
            );
      const unsubscribe = this.#poller.subscribe(id, pollInterval, (record, error) => {
        if (error) {
          // Credential problems are final; throttling, maintenance and network blips are not:
          // keep polling until the wait's own timeout.
          if (isFatal(error)) return finish(() => reject(error));
          lastError = error;
          return;
        }
        if (!record) {
          if (submittedAt && Date.now() - submittedAt.getTime() > RETENTION_MS) {
            return finish(() => reject(new JobExpiredError(id, 'AppFolio keeps job results for 7 days.')));
          }
          if (++empty >= EMPTY_POLLS_BEFORE_EXPIRED) {
            return finish(() =>
              reject(
                new JobExpiredError(
                  id,
                  'AppFolio returns nothing for this ID: results expire after 7 days, or the ID is wrong.',
                ),
              ),
            );
          }
          return;
        }
        empty = 0;
        try {
          onProgress?.(record);
        } catch (progressError) {
          return finish(() => reject(progressError));
        }
        if (record.Status === 'failed')
          return finish(() => reject(new JobFailedError(id, record.ErrorMessage ?? undefined)));
        if (record.Status !== 'finished') return;
        const result = summarizeJob(id, (record.Result ?? []) as JobResultRecord[]) as unknown as JobResult<R>;
        if (throwOnFailures && result.counts.failed > 0) {
          return finish(() =>
            reject(
              new JobFailedError(
                id,
                `${result.counts.failed} of ${result.counts.total} records failed: ${result.failed[0]?.error}`,
              ),
            ),
          );
        }
        finish(() => resolve(result));
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
