/**
 * APIPromise and PagePromise: awaitable results with extra accessors, like the Anthropic SDK.
 *
 *   const vendor = await appfolio.vendors.retrieve(id);                 // the record
 *   const { data, response, idempotentReplayed } = await appfolio.bills.create(body).withResponse();
 *
 *   const page = await appfolio.bills.list(params);                    // first Page
 *   for await (const bill of appfolio.bills.list(params)) { … }        // every item, every page
 */
import { AppFolioError } from './errors.ts';

export interface APIResponse<T> {
  data: T;
  /** A fresh Response with the body AppFolio sent (already read once by the SDK). */
  response: Response;
  requestId: string | undefined;
  /** AppFolio replayed a stored response for this Idempotency-Key (`Idempotent-Replayed: true`). */
  idempotentReplayed: boolean;
  /** Attempts made, including retries. */
  attempts: number;
}

export class APIPromise<T> implements PromiseLike<T> {
  readonly #result: Promise<APIResponse<T>>;

  constructor(result: Promise<APIResponse<T>>) {
    this.#result = result;
  }

  /** The parsed body plus the response, request ID, replay flag and attempt count. */
  withResponse(): Promise<APIResponse<T>> {
    return this.#result;
  }

  /** @internal Transforms the parsed data, keeping response metadata. */
  _map<U>(fn: (data: T) => U): APIPromise<U> {
    return new APIPromise(this.#result.then((r) => ({ ...r, data: fn(r.data) })));
  }

  /** The raw Response. */
  async asResponse(): Promise<Response> {
    return (await this.#result).response;
  }

  // biome-ignore lint/suspicious/noThenProperty: APIPromise is a deliberate thenable (await-able result).
  then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.#result.then((r) => r.data).then(onfulfilled, onrejected);
  }

  catch<R = never>(onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<T | R> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then().finally(onfinally);
  }

  get [Symbol.toStringTag](): string {
    return 'APIPromise';
  }
}

/** One page of a list. */
export class Page<T> {
  readonly data: T[];
  /** AppFolio's `next_page_path` (null on the last page of the last chunk). */
  readonly nextPagePath: string | null;
  readonly #response: () => Response;
  readonly #next: (() => Promise<Page<T>>) | undefined;

  constructor(
    data: T[],
    nextPagePath: string | null,
    response: () => Response,
    next: (() => Promise<Page<T>>) | undefined,
  ) {
    this.data = data;
    this.nextPagePath = nextPagePath;
    this.#response = response;
    this.#next = next;
  }

  /** The HTTP response for this page (built on first access). */
  get response(): Response {
    return this.#response();
  }

  hasNextPage(): boolean {
    return this.#next !== undefined;
  }

  getNextPage(): Promise<Page<T>> {
    if (!this.#next) return Promise.reject(new AppFolioError('No next page. Check hasNextPage() first.'));
    return this.#next();
  }
}

export const DEFAULT_TO_ARRAY_CAP = 100_000;

export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  readonly #first: Promise<Page<T>>;

  constructor(first: Promise<Page<T>>) {
    this.#first = first;
  }

  // biome-ignore lint/suspicious/noThenProperty: PagePromise is a deliberate thenable (awaits to the first page).
  then<R1 = Page<T>, R2 = never>(
    onfulfilled?: ((value: Page<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.#first.then(onfulfilled, onrejected);
  }

  catch<R = never>(onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<Page<T> | R> {
    return this.#first.catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<Page<T>> {
    return this.#first.finally(onfinally);
  }

  /** Every page, in order. Each fetch goes through rate limiting and retries. */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let page = await this.#first;
    yield page;
    while (page.hasNextPage()) {
      page = await page.getNextPage();
      yield page;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) yield* page.data;
  }

  /**
   * Every item in one array. Stops at `limit` when given. Without a limit, throws past 100,000
   * items (`cap`) to prevent accidental memory blowups: iterate with `for await` instead.
   */
  async toArray(options: { limit?: number; cap?: number } = {}): Promise<T[]> {
    const cap = options.cap ?? DEFAULT_TO_ARRAY_CAP;
    const out: T[] = [];
    for await (const item of this) {
      if (options.limit !== undefined && out.length >= options.limit) break;
      if (options.limit === undefined && out.length >= cap) {
        throw new AppFolioError(
          `toArray() stopped at ${cap} items. Pass { limit } or { cap }, or iterate with for await.`,
        );
      }
      out.push(item);
    }
    return out;
  }

  /** The first item, or undefined when the list is empty. Fetches one page. */
  async first(): Promise<T | undefined> {
    for await (const page of this.pages()) {
      if (page.data.length) return page.data[0];
      if (!page.hasNextPage()) return undefined;
    }
    return undefined;
  }

  get [Symbol.toStringTag](): string {
    return 'PagePromise';
  }
}
