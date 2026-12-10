import { describe, expect, test } from 'vitest';
import {
  newIdempotencyKey,
  redact,
  SerialQueue,
  serializeBody,
  stripPaths,
  toFormData,
  validateIdempotencyKey,
} from '../../src/core/body.ts';
import {
  APIError,
  APIUserAbortError,
  AppFolioConfigError,
  AuthenticationError,
  DataUnavailableError,
  IdempotencyKeyReuseError,
  IntegrationDisabledError,
  MissingFilterError,
  makeAPIError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ServiceUnavailableError,
  UnprocessableEntityError,
} from '../../src/core/errors.ts';
import { findHint, HINTS } from '../../src/core/hints.ts';
import {
  buildQuery,
  checkRequiredFilters,
  chunkFilters,
  fillPath,
  normalizeFilters,
  resolvePageSize,
} from '../../src/core/query.ts';
import { backoffDelay, decideRetry, parseRetryAfter } from '../../src/core/retry.ts';
import { validateSchema } from '../../src/core/validate.ts';
import { createBill, listBills, listGlDetails, updateBill } from '../helpers.ts';

describe('filters', () => {
  test('arrays are comma-joined, dates formatted per filter, booleans stringified', () => {
    const filters = normalizeFilters(
      { Id: ['a', 'b'], LastUpdatedAtFrom: new Date('2026-01-02T03:04:05.678Z'), IncludeHidden: true, Skip: undefined },
      listBills,
    );
    expect(buildQuery(filters, 50)).toBe(
      'filters[Id]=a,b&filters[LastUpdatedAtFrom]=2026-01-02T03:04:05Z&filters[IncludeHidden]=true&page[size]=50',
    );
    const gl = normalizeFilters({ DateFrom: new Date('2026-01-31T23:00:00Z'), PropertyId: 'p' }, listGlDetails);
    expect(buildQuery(gl, undefined)).toBe('filters[DateFrom]=2026-01-31&filters[PropertyId]=p');
  });

  test('values are percent-encoded except commas and colons', () => {
    expect(buildQuery(new Map([['Email', 'a b&c@x.com']]), undefined)).toBe('filters[Email]=a%20b%26c%40x.com');
  });

  test('null is rejected; arrays only on multi-value filters', () => {
    expect(() => normalizeFilters({ Id: null }, listBills)).toThrow(AppFolioConfigError);
    expect(() => normalizeFilters({ LastUpdatedAtFrom: ['x'] }, listBills)).toThrow(/single value/);
  });

  test('required groups: one full group passes, otherwise MissingFilterError lists the options', () => {
    expect(() =>
      checkRequiredFilters(normalizeFilters({ LastUpdatedAtFrom: 'x' }, listBills), listBills),
    ).not.toThrow();
    expect(() => checkRequiredFilters(normalizeFilters({}, listBills), listBills)).toThrow(MissingFilterError);
    // An empty list is a mistake, not "no filter": it would be sent as filters[Id]= (possibly everything).
    expect(() => normalizeFilters({ Id: [] }, listBills)).toThrow(/empty list/);
    const error = (() => {
      try {
        checkRequiredFilters(
          normalizeFilters({ DateFrom: '2026-01-01', DateTo: '2026-02-01' }, listGlDetails),
          listGlDetails,
        );
      } catch (e) {
        return e as MissingFilterError;
      }
    })();
    expect(error?.message).toBe(
      'appfolio.glDetails.list() needs filters: DateFrom + DateTo + PropertyId | DateFrom + DateTo + LastUpdatedOnFrom + LastUpdatedOnTo.',
    );
    try {
      checkRequiredFilters(new Map(), listBills);
    } catch (e) {
      expect((e as Error).message).toContain('For a full sync use { LastUpdatedAtFrom: AppFolio.EPOCH }');
    }
  });

  test('oversized ID filters split at the limit, preserving order; comma strings count too', () => {
    const ids = Array.from({ length: 650 }, (_, i) => `id-${i}`);
    const chunks = chunkFilters(normalizeFilters({ Id: ids, LastUpdatedAtFrom: 'x' }, listBills), 300);
    expect(chunks.map((c) => (c.get('Id') as string[]).length)).toEqual([300, 300, 50]);
    expect(chunks[2]?.get('Id')?.[0]).toBe('id-600');
    expect(chunks.every((c) => c.get('LastUpdatedAtFrom') === 'x')).toBe(true);
    const fromString = chunkFilters(normalizeFilters({ Id: ids.join(',') }, listBills), 300);
    expect(fromString).toHaveLength(3);
    expect(chunkFilters(normalizeFilters({ Id: ids.slice(0, 300) }, listBills), 300)).toHaveLength(1);
  });

  test('page size only where settable', () => {
    expect(resolvePageSize({ size: 10 }, listBills)).toBe(10);
    expect(resolvePageSize(undefined, listGlDetails)).toBeUndefined();
    expect(() => resolvePageSize({ size: 10 }, listGlDetails)).toThrow(/doesn't accept page.size/);
    expect(() => resolvePageSize({ size: 0 }, listBills)).toThrow(/positive integer/);
  });

  test('path params are encoded and counted', () => {
    expect(fillPath(updateBill, ['a/b'])).toBe('/bills/a%2Fb');
    expect(() => fillPath(updateBill, [])).toThrow(/needs 1 ID/);
    expect(() => fillPath(updateBill, [''])).toThrow(/non-empty/);
  });
});

describe('bodies', () => {
  test('Dates become dates or date-times by field path', () => {
    const body = serializeBody(
      {
        InvoiceDate: new Date('2026-03-04T10:00:00Z'),
        Posted: new Date('2026-03-04T10:00:00.123Z'),
        LineItems: [{ ServiceFrom: new Date('2026-03-01T00:00:00Z'), X: undefined }],
      },
      createBill,
    );
    expect(body).toEqual({
      InvoiceDate: '2026-03-04',
      Posted: '2026-03-04T10:00:00Z',
      LineItems: [{ ServiceFrom: '2026-03-01' }],
    });
  });

  test('multipart: Blobs become named file parts, other fields strings', () => {
    const file = new File(['%PDF'], 'invoice.pdf', { type: 'application/pdf' });
    const form = toFormData({ File: file, FolderId: 'f1', Position: 2, Skip: undefined }, createBill);
    expect((form.get('File') as File).name).toBe('invoice.pdf');
    expect(form.get('FolderId')).toBe('f1');
    expect(form.get('Position')).toBe('2');
    expect(form.has('Skip')).toBe(false);
  });

  test('idempotency keys: generated keys are unique and valid; user keys are validated', () => {
    const a = newIdempotencyKey();
    expect(a).toMatch(/^afsdk_[0-9a-f-]{36}$/);
    expect(newIdempotencyKey()).not.toBe(a);
    expect(validateIdempotencyKey('invoice-123')).toBe('invoice-123');
    expect(() => validateIdempotencyKey('')).toThrow(AppFolioConfigError);
    expect(() => validateIdempotencyKey('x'.repeat(257))).toThrow(AppFolioConfigError);
    expect(() => validateIdempotencyKey('naïve')).toThrow(AppFolioConfigError);
  });

  test('stripPaths removes nested and array paths in place', () => {
    const record = {
      SocialSecurityNumber: '1',
      Name: 'A',
      Emergency: { SocialSecurityNumber: '2' },
      Applicants: [{ BirthDate: 'x', N: 1 }, { N: 2 }],
    };
    stripPaths(record, [
      'SocialSecurityNumber',
      'Emergency.SocialSecurityNumber',
      'Applicants[].BirthDate',
      'Missing.Deep',
    ]);
    expect(record).toEqual({ Name: 'A', Emergency: {}, Applicants: [{ N: 1 }, { N: 2 }] });
  });

  test('redact masks sensitive names anywhere and leaves the input alone', () => {
    const input = { TaxpayerId: '12-3', Nested: [{ BankAccountNumber: '999', Ok: true }], Empty: { BirthDate: null } };
    expect(redact(input)).toEqual({
      TaxpayerId: '[redacted]',
      Nested: [{ BankAccountNumber: '[redacted]', Ok: true }],
      Empty: { BirthDate: null },
    });
    expect(input.TaxpayerId).toBe('12-3');
  });

  test('SerialQueue runs same-key tasks one at a time, other keys in parallel, and survives failures', async () => {
    const queue = new SerialQueue();
    const log: string[] = [];
    const task =
      (name: string, ms: number, fail = false) =>
      async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      };
    const results = await Promise.allSettled([
      queue.run('a', task('a1', 20, true)),
      queue.run('a', task('a2', 1)),
      queue.run('b', task('b1', 5)),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(log.indexOf('end a1')).toBeLessThan(log.indexOf('start a2'));
    expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('end a1'));
    await new Promise((r) => setTimeout(r, 5));
    expect(queue.size).toBe(0);
  });
});

describe('retry policy', () => {
  const h = (headers: Record<string, string> = {}) => new Headers(headers);
  test('the §8.5 table', () => {
    expect(decideRetry({ error: 'network' }, 0)).toMatchObject({ retry: true, reason: 'network' });
    expect(decideRetry({ error: 'timeout' }, 0)).toMatchObject({ retry: true, reason: 'timeout' });
    expect(decideRetry({ status: 409, headers: h({ 'retry-after': '1' }) }, 0)).toEqual({
      retry: true,
      reason: 'conflict',
      delayMs: 1000,
      fromServer: true,
    });
    expect(decideRetry({ status: 409, headers: h() }, 0)).toEqual({ retry: false });
    expect(decideRetry({ status: 429, headers: h({ 'retry-after': '12' }) }, 0)).toMatchObject({
      retry: true,
      delayMs: 12_000,
      fromServer: true,
    });
    for (const status of [500, 502, 503, 504])
      expect(decideRetry({ status, headers: h() }, 0)).toMatchObject({ retry: true, reason: 'server_error' });
    expect(decideRetry({ status: 533, headers: h({ 'retry-after': '300' }) }, 0)).toMatchObject({
      retry: true,
      reason: 'maintenance',
      delayMs: 300_000,
    });
    for (const status of [400, 401, 403, 404, 414, 422, 701])
      expect(decideRetry({ status, headers: h() }, 0).retry).toBe(false);
  });

  test('Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter('0.5')).toBe(500);
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  test('backoff is full jitter, base 500ms, capped at 8s', () => {
    expect(backoffDelay(0, () => 1)).toBe(500);
    expect(backoffDelay(3, () => 1)).toBe(4000);
    expect(backoffDelay(10, () => 1)).toBe(8000);
    expect(backoffDelay(10, () => 0)).toBe(0);
  });
});

describe('errors and hints', () => {
  const init = (status: number, body: unknown, path = '/bills') => ({
    status,
    method: 'POST',
    path,
    headers: new Headers({ 'x-request-id': 'req-1' }),
    body,
    attempts: 2,
    hint: findHint({
      status,
      message: typeof body === 'string' ? body : JSON.stringify(body),
      path,
      method: 'POST',
      databaseId: 'db-9',
      resource: 'bills',
    }),
  });

  test('status → class', () => {
    expect(makeAPIError(init(401, 'HTTP Token: Access denied.'))).toBeInstanceOf(AuthenticationError);
    expect(makeAPIError(init(403, { code: 403, message: 'x' }))).toBeInstanceOf(PermissionDeniedError);
    expect(makeAPIError(init(404, {}))).toBeInstanceOf(NotFoundError);
    expect(
      makeAPIError(
        init(422, { code: 422, message: 'Idempotency-Key reuse with different request body is not allowed' }),
      ),
    ).toBeInstanceOf(IdempotencyKeyReuseError);
    expect(makeAPIError(init(422, { message: 'x' }))).toBeInstanceOf(UnprocessableEntityError);
    expect(makeAPIError(init(429, {}), { retryAfter: 5, window: 'second' })).toBeInstanceOf(RateLimitError);
    expect(makeAPIError(init(503, {}))).toBeInstanceOf(ServiceUnavailableError);
    expect(makeAPIError(init(533, {}))).toBeInstanceOf(DataUnavailableError);
    expect(makeAPIError(init(701, {}))).toBeInstanceOf(IntegrationDisabledError);
    expect(makeAPIError(init(418, {}))).toBeInstanceOf(APIError);
  });

  test('message format: status, method, path, AppFolio message, hint', () => {
    const error = makeAPIError(init(422, { code: 422, message: 'Vendor not found' }));
    expect(error.message).toBe(
      'AppFolio 422 on POST /bills: "Vendor not found" — hint: Check the VendorId exists (appfolio.vendors.retrieve(id)).',
    );
    expect(error.requestId).toBe('req-1');
    expect(error.appfolioMessage).toBe('Vendor not found');
  });

  test('hints from the table', () => {
    expect(makeAPIError(init(401, 'HTTP Token: Access denied.')).hint).toContain('allowed on database db-9');
    expect(makeAPIError(init(401, 'HTTP Basic: Access denied.')).hint).toContain('2027-03-01');
    expect(makeAPIError(init(422, { message: 'User not found.' })).hint).toContain('Maintenance Tech');
    expect(
      makeAPIError(init(422, { message: 'Required filter PropertyId is missing.' }, '/gl_details')).hint,
    ).toContain('filters.PropertyId');
    expect(makeAPIError(init(414, '')).hint).toContain('maxIdsPerRequest');
    expect(makeAPIError(init(533, {})).hint).toContain('9 PM–4 AM Pacific');
    expect(makeAPIError(init(701, {})).hint).toContain('disabled this integration');
    expect(HINTS.every((rule) => rule.title.length > 0)).toBe(true);
  });

  test('422 bodies with an errors list or field map', () => {
    expect(makeAPIError(init(422, { errors: [{ message: 'A is bad' }, 'B is bad'] })).errors).toEqual([
      'A is bad',
      'B is bad',
    ]);
    expect(makeAPIError(init(422, { errors: { VendorId: ["can't be blank"] } })).errors).toEqual([
      "VendorId can't be blank",
    ]);
  });

  test('APIUserAbortError carries an AbortError cause', () => {
    const error = new APIUserAbortError();
    expect((error.cause as DOMException).name).toBe('AbortError');
  });

  test('toJSON is safe to log', () => {
    const json = makeAPIError(init(401, 'HTTP Token: Access denied.')).toJSON();
    expect(Object.keys(json)).not.toContain('headers');
    expect(Object.keys(json)).not.toContain('body');
    expect(JSON.stringify(json)).not.toContain('secret');
  });
});

describe('validateSchema', () => {
  const schema = {
    type: 'object',
    properties: {
      Id: { type: 'string', format: 'uuid' },
      Status: { enum: ['a', 'b'] },
      Amount: { type: ['string', 'null'] },
      Items: { type: 'array', items: { type: 'object', properties: { N: { type: 'integer' } } } },
    },
  };
  test('passes a conforming record', () => {
    expect(
      validateSchema(schema, {
        Id: '0b0f2d0e-1111-4222-8333-444455556666',
        Status: 'a',
        Amount: null,
        Items: [{ N: 1 }],
      }),
    ).toEqual([]);
  });
  test('reports paths and expectations, never values', () => {
    const problems = validateSchema(schema, {
      Id: 'secret-not-uuid',
      Status: 'c',
      Amount: 5,
      Items: [{ N: 1.5 }],
      Extra: 1,
    });
    expect(problems).toEqual([
      '$.Id: not a valid uuid',
      '$.Status: value not in enum [a, b]',
      '$.Amount: expected string | null, got integer',
      '$.Items[0].N: expected integer, got number',
      '$.Extra: field not in the spec',
    ]);
    expect(problems.join(' ')).not.toContain('secret-not-uuid');
  });
});
