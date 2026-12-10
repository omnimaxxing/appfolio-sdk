/**
 * Mock AppFolio: `appfolio-sdk/testing`. A `fetch` that behaves like the Database API, for tests.
 *
 *   const mock = createMockAppFolio({ seed: 1 });
 *   const appfolio = new AppFolio({ clientId: 'id', clientSecret: 's', developerId: 'd', databaseId: 'db', fetch: mock.fetch });
 *
 * It serves deterministic synthetic records (generated from the spec's JSON Schemas; IDs link across
 * resources), pages with `next_page_path`, enforces required filters and AppFolio's rate limits,
 * simulates idempotency, async jobs, OAuth and Basic auth, maintenance (533), disabled
 * integrations (701), entitlement 403s, and injected faults. Data is synthetic: never real.
 */
import type { OperationMeta } from '../core/operation.ts';
import { buildQuery } from '../core/query.ts';
import { SERVER_TAG, sleep } from '../core/runtime.ts';
import { operations } from '../generated/operations.ts';
import { schemas } from '../generated/schemas.ts';
import { createWebhookTestKey, signWebhookPayload, type WebhookTestKey } from '../webhooks/sign.ts';
import { generateRecord, hashString, prng, uuid } from './data.ts';

export { createWebhookTestKey, signWebhookPayload, type WebhookTestKey } from '../webhooks/sign.ts';

export interface MockFault {
  /** Only for this HTTP method. */
  method?: string;
  /** Respond with this status (e.g. 429, 500, 503, 533, 701). */
  status?: number;
  /** Seconds, sent as `Retry-After`. */
  retryAfter?: number;
  body?: unknown;
  /** How many requests this fault answers. Default 1. */
  times?: number;
  /** Throw like a dropped connection instead of answering. */
  network?: boolean;
  /** Wait this long before answering (use with a client timeout). */
  delayMs?: number;
}

export interface MockAppFolioOptions {
  /** Seed for the synthetic data. Default 1. */
  seed?: number;
  /** Milliseconds per response, or a [min, max] range. Default 0. */
  latency?: number | [number, number];
  /** Keyed by operationId, or a path (prefix) such as '/bills' or '/oauth/token'. */
  faults?: Record<string, MockFault[]>;
  /** Records per resource (`'bills'`, `'glDetails'`, `'communityAssociations.homeowners'`). Default 25. */
  records?: Record<string, number>;
  /** AppFolio's limits per credential. `false` disables them. */
  rateLimits?: false | { perSecond?: number; perMinute?: number; perHour?: number; classPer15s?: number };
  /** Accepted credentials. Default: any non-empty pair. */
  credentials?: { clientId: string; clientSecret: string }[];
  /** Accepted database IDs for OAuth. Default: any. */
  databases?: string[];
  /** Resources (e.g. `'leases'`) that answer 403, as for a credential without that scope. */
  forbidden?: string[];
  /** OAuth token lifetime. Default 300. */
  tokenTtlSeconds?: number;
  /** Polls before an async job finishes. Default 2. */
  jobSteps?: number;
  /** Async-job records whose ReferenceId matches fail. Default: ReferenceIds starting with "fail". */
  failRecord?: (record: Record<string, unknown>) => string | undefined;
}

export interface MockRequest {
  method: string;
  /** Path without `/api/v0` and without the query. */
  path: string;
  query: string;
  status: number;
  operationId: string | undefined;
  databaseId: string | null;
  idempotencyKey: string | null;
  replayed: boolean;
}

export interface MockJob {
  Id: string;
  Status: 'pending' | 'running' | 'finished' | 'failed';
  Result: Record<string, unknown>[];
  ErrorMessage?: string;
  items: Record<string, unknown>[];
  polls: number;
  expired: boolean;
}

export interface MockState {
  /** The records of a resource (generated on first access). Mutate freely. */
  records(resource: string): Record<string, unknown>[];
  /** Adds records (an `Id` is generated when missing). */
  insert(resource: string, records: Record<string, unknown>[]): Record<string, unknown>[];
  requests: MockRequest[];
  jobs: Map<string, MockJob>;
  /** How many 429s the mock has served. A well-behaved client keeps this at 0. */
  readonly rateLimited: number;
}

export interface MockAppFolio {
  fetch: typeof fetch;
  state: MockState;
  /** Every request answers 533 with this Retry-After until `endMaintenance()`. */
  maintenance(retryAfterSeconds?: number): void;
  endMaintenance(): void;
  /** Every request answers 701 (the customer disabled the integration). */
  disableIntegration(disabled?: boolean): void;
  /** Invalidate every issued OAuth token (the next request gets a 401). */
  expireTokens(): void;
  addFault(key: string, fault: MockFault): void;
  failJob(jobId: string, message?: string): void;
  expireJob(jobId: string): void;
  /** Sign a webhook payload with the mock's key; the mock serves the matching JWKS. */
  signWebhook(event: unknown): Promise<{ body: string; signature: string; headers: Record<string, string> }>;
}

interface Route {
  meta: OperationMeta;
  regex: RegExp;
  params: number;
}

let mockServers = 0;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
const API = '/api/v0';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const init = {
    status: status >= 200 && status <= 599 ? status : 200,
    headers: {
      'content-type': 'application/json',
      'x-request-id': `mock-${Math.random().toString(36).slice(2)}`,
      ...headers,
    },
  };
  const response =
    status === 204 ? new Response(null, { ...init, status: 204 }) : new Response(JSON.stringify(body), init);
  if (status < 200 || status > 599) {
    // AppFolio's 701 is outside the Fetch API's 200–599 range; real fetch surfaces it, so we do too.
    Object.defineProperty(response, 'status', { value: status });
    Object.defineProperty(response, 'ok', { value: false });
  }
  return response;
}

const textResponse = (status: number, text: string) =>
  new Response(text, { status, headers: { 'content-type': 'text/plain' } });

const error = (status: number, message: string, headers: Record<string, string> = {}) =>
  jsonResponse(status, { code: status, message }, headers);

function parseFilters(search: URLSearchParams): {
  filters: Map<string, string>;
  pageSize?: number;
  pageNumber: number;
} {
  const filters = new Map<string, string>();
  let pageSize: number | undefined;
  let pageNumber = 1;
  for (const [key, value] of search) {
    const filter = /^filters\[(\w+)\]$/.exec(key);
    if (filter) filters.set(filter[1] as string, value);
    else if (key === 'page[size]') pageSize = Number(value);
    else if (key === 'page[number]') pageNumber = Number(value);
  }
  return { filters, ...(pageSize === undefined ? {} : { pageSize }), pageNumber };
}

export function createMockAppFolio(options: MockAppFolioOptions = {}): MockAppFolio {
  const seed = options.seed ?? 1;
  const jobSteps = options.jobSteps ?? 2;
  const tokenTtl = (options.tokenTtlSeconds ?? 300) * 1000;
  const limits =
    options.rateLimits === false
      ? undefined
      : { perSecond: 8, perMinute: 256, perHour: 4096, classPer15s: 5, ...options.rateLimits };
  const failRecord =
    options.failRecord ??
    ((r: Record<string, unknown>) =>
      String(r.ReferenceId ?? '').startsWith('fail')
        ? `Requested parameter (${String(r.ReferenceId)}) not found.`
        : undefined);
  const faults = new Map<string, MockFault[]>(
    Object.entries(options.faults ?? {}).map(([k, v]) => [k, v.map((f) => ({ ...f }))]),
  );
  const metas = Object.values(operations) as OperationMeta[];
  const routes: Route[] = metas
    .map((meta) => ({
      meta,
      regex: new RegExp(`^${meta.path.replace(/\{[^}]+\}/g, '([^/]+)')}$`),
      params: (meta.path.match(/\{/g) ?? []).length,
    }))
    .sort((a, b) => a.params - b.params);
  const listByType = new Map(
    metas.filter((m) => m.name === 'list' && m.responseType).map((m) => [m.responseType as string, m.resource]),
  );

  const collections = new Map<string, Record<string, unknown>[]>();
  const generating = new Set<string>();
  const tokens = new Map<string, { clientId: string; expiresAt: number }>();
  const idempotency = new Map<
    string,
    { hash: string; status: 'processing' | 'done'; response?: { status: number; body: unknown } }
  >();
  const windows = new Map<string, { bucket: number; count: number }>();
  const jobs = new Map<string, MockJob>();
  const requests: MockRequest[] = [];
  let rateLimited = 0;
  let maintenanceRetryAfter: number | undefined;
  let integrationDisabled = false;
  let webhookKey: Promise<WebhookTestKey> | undefined;

  function records(resource: string): Record<string, unknown>[] {
    let list = collections.get(resource);
    if (list) return list;
    list = [];
    collections.set(resource, list);
    const meta = metas.find((m) => m.resource === resource && m.name === 'list');
    const schema = meta?.responseType ? schemas[meta.responseType] : undefined;
    if (!schema) return list;
    generating.add(resource);
    const rand = prng(seed ^ hashString(resource));
    const count = options.records?.[resource] ?? 25;
    for (let index = 0; index < count; index++) {
      list.push(
        generateRecord(schema, {
          rand,
          index,
          now: Date.UTC(2026, 11, 1),
          linkedId: (field) => {
            const target = listByType.get(field.replace(/Id$/, ''));
            if (!target || target === resource || generating.has(target)) return undefined;
            const pool = records(target);
            return pool.length ? (pool[Math.floor(rand() * pool.length)]?.Id as string) : undefined;
          },
        }),
      );
    }
    generating.delete(resource);
    return list;
  }

  function insert(resource: string, items: Record<string, unknown>[]): Record<string, unknown>[] {
    const list = records(resource);
    const rand = prng(seed ^ hashString(`${resource}:insert:${list.length}`));
    const added = items.map((item) => ({ Id: uuid(rand), ...item }));
    list.push(...added);
    return added;
  }

  function takeFault(meta: OperationMeta | undefined, path: string, method: string): MockFault | undefined {
    for (const [key, list] of faults) {
      const matches =
        key === meta?.id || path === key || path.startsWith(`${key}/`) || (key.startsWith('/') && path.startsWith(key));
      if (!matches) continue;
      const index = list.findIndex((f) => !f.method || f.method.toUpperCase() === method);
      if (index < 0) continue;
      const fault = list[index] as MockFault;
      fault.times = (fault.times ?? 1) - 1;
      if (fault.times <= 0) list.splice(index, 1);
      return fault;
    }
    return undefined;
  }

  async function applyFault(fault: MockFault, signal: AbortSignal | null | undefined): Promise<Response> {
    if (fault.delayMs) await sleep(fault.delayMs, signal ?? undefined);
    if (fault.network) throw new TypeError('fetch failed (mock network fault)');
    const status = fault.status ?? 500;
    const headers: Record<string, string> =
      fault.retryAfter === undefined ? {} : { 'retry-after': String(fault.retryAfter) };
    if (status === 401) return textResponse(401, 'HTTP Token: Access denied.');
    return jsonResponse(status, fault.body ?? { code: status, message: `Mock fault ${status}` }, headers);
  }

  /** Fixed windows per credential; returns seconds to wait when over a limit. */
  function overLimit(credential: string, rateClass: string | undefined): number | undefined {
    if (!limits) return undefined;
    const now = Date.now();
    const checks: [string, number, number][] = [
      ['s', 1000, limits.perSecond],
      ['m', 60_000, limits.perMinute],
      ['h', 3_600_000, limits.perHour],
    ];
    if (rateClass) checks.push([`c:${rateClass}`, 15_000, limits.classPer15s]);
    for (const [name, size, limit] of checks) {
      const key = `${credential}|${name}`;
      const bucket = Math.floor(now / size);
      const w = windows.get(key);
      const count = w && w.bucket === bucket ? w.count : 0;
      if (count >= limit) return Math.max(1, Math.ceil(((bucket + 1) * size - now) / 1000));
    }
    for (const [name, size] of checks) {
      const key = `${credential}|${name}`;
      const bucket = Math.floor(now / size);
      const w = windows.get(key);
      windows.set(key, { bucket, count: w && w.bucket === bucket ? w.count + 1 : 1 });
    }
    return undefined;
  }

  function authenticate(request: Request): { credential: string } | Response {
    const auth = request.headers.get('authorization') ?? '';
    if (!request.headers.get('x-appfolio-developer-id')) return textResponse(401, 'HTTP Token: Access denied.');
    if (auth.startsWith('Bearer ')) {
      const token = tokens.get(auth.slice(7));
      if (!token || token.expiresAt <= Date.now()) return textResponse(401, 'HTTP Token: Access denied.');
      const db = request.headers.get('x-appfolio-database-id');
      if (!db || (options.databases && !options.databases.includes(db)))
        return textResponse(401, 'HTTP Token: Access denied.');
      return { credential: token.clientId };
    }
    if (auth.startsWith('Basic ')) {
      const [id, secret] = atob(auth.slice(6)).split(':');
      if (
        !id ||
        !secret ||
        (options.credentials && !options.credentials.some((c) => c.clientId === id && c.clientSecret === secret))
      ) {
        return textResponse(401, 'HTTP Basic: Access denied.');
      }
      return { credential: id };
    }
    return textResponse(401, 'HTTP Token: Access denied.');
  }

  async function tokenEndpoint(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const id = form.get('client_id');
    const secret = form.get('client_secret');
    const valid =
      form.get('grant_type') === 'client_credentials' &&
      id &&
      secret &&
      (!options.credentials || options.credentials.some((c) => c.clientId === id && c.clientSecret === secret));
    if (!valid) return jsonResponse(401, { error: 'invalid_client' });
    const token = `mock_${uuid(Math.random)}`;
    tokens.set(token, { clientId: id, expiresAt: Date.now() + tokenTtl });
    return jsonResponse(200, { access_token: token, token_type: 'Bearer', expires_in: tokenTtl / 1000 });
  }

  function matches(record: Record<string, unknown>, name: string, value: string, meta: OperationMeta): boolean {
    const values = meta.multiFilters?.includes(name) ? value.split(',') : [value];
    if (name === 'LastUpdatedAtFrom') {
      // Like live AppFolio: exclusive to the second (docs/gotchas.md, "exclusive to the second").
      const from = Math.floor(Date.parse(value) / 1000);
      return typeof record.LastUpdatedAt !== 'string' || Math.floor(Date.parse(record.LastUpdatedAt) / 1000) > from;
    }
    let field = record[name];
    if (field === undefined && name.endsWith('Id') && `${meta.responseType}Id` === name) field = record.Id;
    if (field === undefined || typeof field === 'object') return true; // filter not represented in the mock's data
    return values.includes(String(field));
  }

  function list(meta: OperationMeta, url: URL): Response {
    const { filters, pageSize, pageNumber } = parseFilters(url.searchParams);
    const groups = meta.requiredFilters ?? [];
    if (groups.length && !groups.some((g) => g.every((n) => filters.get(n)))) {
      const missing = (groups[0] ?? []).find((n) => !filters.get(n));
      return error(422, `Required filter ${missing} is missing.`);
    }
    // Like live AppFolio: ID filters must be UUIDs (docs/gotchas.md, "the nil UUID is invalid").
    for (const [name, value] of filters) {
      if (/Id$/.test(name) && value.split(',').some((v) => !UUID_PATTERN.test(v.trim()) || NIL_UUID.test(v.trim()))) {
        return error(422, `Invalid value passed. filters[${name}] must be in UUID format.`);
      }
    }
    if (pageSize !== undefined && !meta.pagination?.sizeSettable)
      return error(400, 'page[size] is not supported for this endpoint.');
    let rows: Record<string, unknown>[];
    if (meta.resource === 'jobs') {
      const ids = (filters.get('Id') ?? '').split(',');
      rows = ids.flatMap((id) => {
        const job = jobs.get(id);
        if (!job || job.expired) return [];
        advanceJob(job);
        const { items: _items, polls: _polls, expired: _expired, ...visible } = job;
        return [visible];
      });
    } else {
      rows = records(meta.resource).filter((r) => [...filters].every(([n, v]) => matches(r, n, v, meta)));
    }
    const size = Math.min(pageSize ?? meta.pagination?.defaultSize ?? 1000, meta.pagination?.defaultSize ?? 1000);
    const start = (pageNumber - 1) * size;
    const data = rows.slice(start, start + size);
    let next: string | null = null;
    if (start + size < rows.length) {
      // Encoded the way the SDK sends filters, so values with &, # or spaces survive to page 2.
      const query = buildQuery(new Map(filters), pageSize);
      next = `${API}${url.pathname.slice(API.length)}?${query ? `${query}&` : ''}page[number]=${pageNumber + 1}`;
    }
    return jsonResponse(200, { data, next_page_path: next });
  }

  function advanceJob(job: MockJob): void {
    if (job.Status === 'finished' || job.Status === 'failed') return;
    job.polls++;
    if (job.polls < jobSteps) {
      job.Status = job.polls === 1 ? 'pending' : 'running';
      return;
    }
    job.Status = 'finished';
    job.Result = job.items.map((item, i) => {
      const failure = failRecord(item);
      return {
        ReferenceId: item.ReferenceId ?? String(i),
        ResourceId: failure ? null : uuid(prng(hashString(`${job.Id}:${i}`))),
        successful: !failure,
        errors: failure ? [failure] : [],
      };
    });
  }

  async function write(
    meta: OperationMeta,
    request: Request,
    args: string[],
  ): Promise<{ status: number; body: unknown }> {
    let body: Record<string, unknown> = {};
    if (meta.multipart) {
      const form = await request.formData().catch(() => undefined);
      const file = form?.get('File');
      if (!(file instanceof Blob)) return { status: 422, body: { code: 422, message: 'File is required.' } };
      body = Object.fromEntries([...(form as FormData)].filter(([k]) => k !== 'File'));
      // Shaped like AppFolio's attachment records: { Id, Name, ContentType, CreatedAt, EntityId, URL }.
      body.Name = (file as File).name;
      body.ContentType = (file as File).type || 'application/octet-stream';
    } else if (meta.method !== 'DELETE') {
      const text = await request.text();
      try {
        body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        return { status: 400, body: { code: 400, message: 'The request was not processed due to invalid syntax.' } };
      }
    }
    const items = Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : undefined;
    if (meta.async) {
      if (!items?.length) return { status: 422, body: { code: 422, message: 'data is required.' } };
      const job: MockJob = { Id: uuid(Math.random), Status: 'pending', Result: [], items, polls: 0, expired: false };
      jobs.set(job.Id, job);
      return { status: 202, body: { JobId: job.Id } };
    }
    const collection = meta.resource;
    if (meta.name.startsWith('bulk')) {
      const created = insert(
        collection,
        (items ?? []).map(({ ReferenceId: _r, ...rest }) => rest),
      );
      return {
        status: meta.method === 'PUT' ? 200 : 201,
        body: { data: created.map((r, i) => ({ ReferenceId: items?.[i]?.ReferenceId ?? String(i), Id: r.Id })) },
      };
    }
    const now = `${new Date().toISOString().slice(0, 19)}Z`;
    if (meta.method === 'POST' && !meta.pathParams?.length) {
      const [created] = insert(collection, [{ ...body, LastUpdatedAt: now }]);
      return {
        status: 201,
        body:
          collection === 'bills'
            ? { Id: created?.Id, Number: String(1000 + records(collection).length) }
            : { Id: created?.Id },
      };
    }
    if (meta.method === 'POST') {
      const parentField = meta.pathParams?.[0] as string;
      const [created] = insert(collection, [
        {
          ...body,
          [parentField]: args[0],
          EntityId: args[0],
          CreatedAt: now,
          URL: `https://mock.appfolio.test/${collection}/${args[0]}`,
        },
      ]);
      return { status: 201, body: { Id: created?.Id } };
    }
    // PATCH / PUT / DELETE on a record: the last path argument is its ID.
    const id = args[args.length - 1];
    const list = records(collection);
    const index = list.findIndex((r) => r.Id === id);
    if (index < 0 && meta.method !== 'PUT')
      return { status: 404, body: { code: 404, message: 'The requested resource could not be found.' } };
    if (meta.method === 'DELETE') {
      list.splice(index, 1);
      return { status: 204, body: undefined };
    }
    if (index < 0) {
      const [created] = insert(collection, [{ ...body, Id: id, LastUpdatedAt: now }]);
      return { status: 200, body: { Id: created?.Id } };
    }
    Object.assign(list[index] as object, body, { LastUpdatedAt: now });
    return { status: meta.name === 'update' && meta.path.startsWith('/units/') ? 201 : 200, body: { Id: id } };
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    if (url.pathname === '/.well-known/jwks.json') {
      webhookKey ??= createWebhookTestKey('mock-key');
      return jsonResponse(200, (await webhookKey).jwks);
    }
    if (url.pathname === '/oauth/token') {
      const fault = takeFault(undefined, '/oauth/token', method);
      if (fault) return applyFault(fault, request.signal);
      return tokenEndpoint(request);
    }
    if (!url.pathname.startsWith(API)) return error(404, 'Not Found');
    const path = url.pathname.slice(API.length);
    const route = routes.find((r) => r.meta.method === method && r.regex.test(path));
    const log: MockRequest = {
      method,
      path,
      query: url.search,
      status: 0,
      operationId: route?.meta.id,
      databaseId: request.headers.get('x-appfolio-database-id'),
      idempotencyKey: request.headers.get('idempotency-key'),
      replayed: false,
    };
    requests.push(log);
    const finish = (response: Response) => {
      log.status = response.status;
      log.replayed = response.headers.get('idempotent-replayed') === 'true';
      if (response.status === 429) rateLimited++;
      return response;
    };

    const fault = takeFault(route?.meta, path, method);
    if (fault) return finish(await applyFault(fault, request.signal));
    if (integrationDisabled) return finish(error(701, 'Invalid Credential'));
    if (maintenanceRetryAfter !== undefined) {
      return finish(
        error(533, 'Data is currently unavailable. Please try again later.', {
          'retry-after': String(maintenanceRetryAfter),
        }),
      );
    }
    const auth = authenticate(request);
    if (auth instanceof Response) return finish(auth);
    const wait = overLimit(auth.credential, route?.meta.rateClass);
    if (wait !== undefined) return finish(error(429, 'Too Many Requests', { 'retry-after': String(wait) }));
    if (!route) return finish(error(404, 'Not Found'));
    const { meta } = route;
    if (options.forbidden?.some((r) => meta.resource === r || meta.resource.startsWith(`${r}.`))) {
      return finish(error(403, 'Insufficient permissions to access this API endpoint.'));
    }
    const args = (route.regex.exec(path) ?? []).slice(1).map(decodeURIComponent);

    if (meta.method === 'GET') {
      if (meta.unwrapData) {
        const record = records(meta.resource).find((r) => r.Id === args[0]);
        return finish(
          record ? jsonResponse(200, { data: record }) : error(404, 'The requested resource could not be found.'),
        );
      }
      return finish(list(meta, url));
    }

    const key = request.headers.get('idempotency-key');
    if (key !== null && key !== '' && meta.method !== 'DELETE') {
      if (key.length > 256 || !/^[\x20-\x7E]+$/.test(key)) return finish(error(400, 'Invalid Idempotency-Key.'));
      const scope = `${auth.credential}|${path}|${key}`;
      const hash = String(hashString(await request.clone().text()));
      const seen = idempotency.get(scope);
      if (seen?.status === 'processing')
        return finish(error(409, 'A request with this Idempotency-Key is still processing.', { 'retry-after': '1' }));
      if (seen && seen.hash !== hash)
        return finish(error(422, 'Idempotency-Key reuse with different request body is not allowed'));
      if (seen?.response)
        return finish(jsonResponse(seen.response.status, seen.response.body, { 'idempotent-replayed': 'true' }));
      idempotency.set(scope, { hash, status: 'processing' });
      const result = await write(meta, request, args);
      // Validation 422s and server errors are not stored: a retry runs again.
      if (result.status >= 400) idempotency.delete(scope);
      else idempotency.set(scope, { hash, status: 'done', response: result });
      return finish(jsonResponse(result.status, result.body));
    }
    const result = await write(meta, request, args);
    return finish(jsonResponse(result.status, result.body));
  }

  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const signal = init?.signal ?? request.signal;
    if (signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError');
    const latency = options.latency;
    const delay = Array.isArray(latency) ? latency[0] + Math.random() * (latency[1] - latency[0]) : (latency ?? 0);
    if (delay > 0)
      await sleep(delay, signal ?? undefined).catch(() => {
        throw new DOMException('This operation was aborted', 'AbortError');
      });
    return handle(request);
  };

  return {
    // A separate server: clients on this mock never share tokens, limits or webhook keys with other mocks or AppFolio.
    fetch: Object.assign(mockFetch, { [SERVER_TAG]: `mock-${++mockServers}` }) as typeof fetch,
    state: {
      records,
      insert,
      requests,
      jobs,
      get rateLimited() {
        return rateLimited;
      },
    },
    maintenance(retryAfterSeconds = 30) {
      maintenanceRetryAfter = retryAfterSeconds;
    },
    endMaintenance() {
      maintenanceRetryAfter = undefined;
    },
    disableIntegration(disabled = true) {
      integrationDisabled = disabled;
    },
    expireTokens() {
      tokens.clear();
    },
    addFault(key, fault) {
      faults.set(key, [...(faults.get(key) ?? []), { ...fault }]);
    },
    failJob(jobId, message = 'Job failed to complete') {
      const job = jobs.get(jobId);
      if (job) Object.assign(job, { Status: 'failed', ErrorMessage: message, Result: [] });
    },
    expireJob(jobId) {
      const job = jobs.get(jobId);
      if (job) job.expired = true;
    },
    async signWebhook(event) {
      webhookKey ??= createWebhookTestKey('mock-key');
      const signed = await signWebhookPayload(event, await webhookKey);
      return { ...signed, headers: { 'content-type': 'application/json', 'x-jws-signature': signed.signature } };
    },
  };
}
