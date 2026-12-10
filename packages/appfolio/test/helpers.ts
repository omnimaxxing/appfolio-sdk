import { resetAuthState } from '../src/core/auth.ts';
import type { ClientOptions } from '../src/core/config.ts';
import type { OperationMeta } from '../src/core/operation.ts';
import { resetRateLimiters } from '../src/core/rate-limiter.ts';
import { SERVER_TAG } from '../src/core/runtime.ts';
import { resetTransportState } from '../src/core/transport.ts';
import { AppFolio } from '../src/generated/client.ts';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | FormData | Uint8Array | undefined;
}

export type Handler = (call: RecordedCall, index: number) => Response | Promise<Response>;

/** A fetch that records every API call and answers with `handler`. Token requests are answered automatically. */
let fakeServers = 0;

export function fakeFetch(handler: Handler, tokenHandler?: (n: number) => Response) {
  const calls: RecordedCall[] = [];
  let tokenRequests = 0;
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (url.endsWith('/oauth/token')) {
      tokenRequests++;
      return tokenHandler
        ? tokenHandler(tokenRequests)
        : json({ access_token: `tok-${tokenRequests}`, expires_in: 300 });
    }
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body as string | FormData | Uint8Array | undefined,
    };
    calls.push(call);
    // Like real fetch: an abort rejects the pending request.
    const signal = init?.signal;
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    const response = await Promise.race([Promise.resolve(handler(call, calls.length - 1)), aborted]);
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return response;
  };
  return {
    fetch: Object.assign(fn, { [SERVER_TAG]: `fake-${++fakeServers}` }) as typeof fetch, // each fake is its own server
    calls,
    get tokenRequests() {
      return tokenRequests;
    },
  };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A response with any status, including ones `new Response()` refuses (e.g. AppFolio's 701). */
export function statusResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const response = json(body, 200, headers);
  Object.defineProperty(response, 'status', { value: status });
  Object.defineProperty(response, 'ok', { value: status >= 200 && status < 300 });
  return response;
}

export function text(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain', ...headers } });
}

let counter = 0;

/** A client with a unique credential (so no shared limiter/token state leaks between tests). */
export function testClient(fetch: typeof globalThis.fetch, options: ClientOptions = {}): AppFolio {
  counter++;
  return new AppFolio({
    clientId: `client-${counter}`,
    clientSecret: 'secret',
    developerId: 'dev-1',
    databaseId: 'db-1',
    logLevel: 'off',
    fetch,
    ...options,
  });
}

export function resetAll(): void {
  resetRateLimiters();
  resetAuthState();
  resetTransportState();
}

export const listBills: OperationMeta = {
  id: 'getBills',
  method: 'GET',
  path: '/bills',
  resource: 'bills',
  name: 'list',
  pagination: { defaultSize: 1000, sizeSettable: true },
  requiredFilters: [['Id'], ['LastUpdatedAtFrom']],
  multiFilters: ['Id'],
  dateFilters: { LastUpdatedAtFrom: 'date-time' },
};

export const listGlDetails: OperationMeta = {
  id: 'getGlDetail',
  method: 'GET',
  path: '/gl_details',
  resource: 'glDetails',
  name: 'list',
  rateClass: 'gl_details',
  concurrency: 1,
  pagination: { defaultSize: 1500, sizeSettable: false },
  requiredFilters: [
    ['DateFrom', 'DateTo', 'PropertyId'],
    ['DateFrom', 'DateTo', 'LastUpdatedOnFrom', 'LastUpdatedOnTo'],
  ],
  multiFilters: ['PropertyId', 'GlAccountId'],
  dateFilters: { DateFrom: 'date', DateTo: 'date' },
};

export const createBill: OperationMeta = {
  id: 'createBill',
  method: 'POST',
  path: '/bills',
  resource: 'bills',
  name: 'create',
  idempotent: true,
  bodyDateFields: ['InvoiceDate', 'DueDate', 'LineItems[].ServiceFrom'],
};

export const updateBill: OperationMeta = {
  id: 'updateBill',
  method: 'PATCH',
  path: '/bills/{billId}',
  resource: 'bills',
  name: 'update',
  pathParams: ['billId'],
  idempotent: true,
};

export const listTenants: OperationMeta = {
  id: 'getTenants',
  method: 'GET',
  path: '/tenants',
  resource: 'tenants',
  name: 'list',
  pagination: { defaultSize: 1000, sizeSettable: true },
  requiredFilters: [['Id'], ['LastUpdatedAtFrom']],
  multiFilters: ['Id'],
  sensitive: ['SocialSecurityNumber', 'BirthDate', 'Emergency.SocialSecurityNumber', 'Applicants[].BirthDate'],
  responseType: 'Tenant',
};

export const retrieveOwner: OperationMeta = {
  id: 'getOwner',
  method: 'GET',
  path: '/owners/{ownerId}',
  resource: 'owners',
  name: 'retrieve',
  pathParams: ['ownerId'],
  unwrapData: true,
};
