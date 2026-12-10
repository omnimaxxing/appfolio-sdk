/**
 * Calls every one of the 169 generated methods and checks the request against AppFolio's *raw* spec
 * snapshot (not our operations table), so naming or path-param mistakes can't hide behind a table
 * that was generated from the same source.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { operations } from '../src/generated/operations.ts';
import type { OperationMeta } from '../src/index.ts';
import { fakeFetch, json, resetAll, testClient } from './helpers.ts';

beforeEach(() => resetAll());

type Obj = Record<string, unknown>;
// AppFolio's spec is private: the companion repo appfolio-sdk-private (sibling checkout) or APPFOLIO_SPEC_DIR.
// In a public clone this file's checks skip.
const specDir =
  process.env.APPFOLIO_SPEC_DIR ??
  [join(import.meta.dirname, '../../../../appfolio-sdk-private/spec'), join(import.meta.dirname, '../../../spec')].find(
    (dir) => existsSync(join(dir, 'snapshots/2026-12-09/openapi.json')),
  );
const raw = (
  specDir ? JSON.parse(readFileSync(join(specDir, 'snapshots/2026-12-09/openapi.json'), 'utf8')) : { paths: {} }
) as { paths: Record<string, Record<string, Obj>> };

const rawById = new Map<string, { method: string; path: string }>();
for (const [path, item] of Object.entries(raw.paths)) {
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    const op = item[method];
    if (op) rawById.set(String(op.operationId), { method: method.toUpperCase(), path });
  }
}

function placeholderFilters(meta: OperationMeta): Record<string, unknown> {
  const group = meta.requiredFilters?.[0] ?? [];
  return Object.fromEntries(group.map((name) => [name, meta.dateFilters?.[name] ? '2026-01-01' : 'x']));
}

function respond(meta: OperationMeta, url: string): Response {
  if (meta.method === 'DELETE') return new Response(null, { status: 204 });
  if (meta.async) return json({ JobId: 'job-1' }, 202);
  if (meta.unwrapData) return json({ data: { Id: url.split('/').pop() } });
  if (meta.pagination) return json({ data: [{ Id: 'p0' }], next_page_path: null });
  return json({ Id: 'x' }, meta.method === 'POST' ? 201 : 200);
}

const entries = Object.values(operations) as OperationMeta[];

describe.skipIf(!specDir)('every generated method sends the request AppFolio documents', () => {
  test.each(entries.map((meta) => [`${meta.resource}.${meta.name}`, meta] as const))('%s', async (_label, meta) => {
    const api = fakeFetch((call) => respond(meta, call.url));
    const client = testClient(api.fetch);
    let target: Obj = client as unknown as Obj;
    for (const part of meta.resource.split('.')) target = target[part] as Obj;
    const method = target[meta.name] as (...args: unknown[]) => PromiseLike<unknown>;

    const pathArgs = (meta.pathParams ?? []).map((_, i) => `p${i}`);
    const args: unknown[] = [...pathArgs];
    if (meta.pagination) args.push({ filters: placeholderFilters(meta) });
    else if (meta.method !== 'GET' && meta.method !== 'DELETE') {
      args.push(meta.multipart ? { File: new File(['x'], 'a.pdf') } : /bulk/i.test(meta.name) ? { data: [] } : {});
    }
    await method.apply(target, args);

    const expected = rawById.get(meta.id);
    expect(expected, `operationId ${meta.id} is in the raw snapshot`).toBeDefined();
    let i = 0;
    const expectedPath = `/api/v0${expected?.path.replace(/\{[^}]+\}/g, () => `p${i++}`)}`;
    expect(api.calls).toHaveLength(1);
    const call = api.calls[0];
    expect(call?.method).toBe(expected?.method);
    expect(new URL(call?.url ?? '').pathname).toBe(expectedPath);
    expect(call?.headers.has('idempotency-key')).toBe(['POST', 'PATCH', 'PUT'].includes(expected?.method ?? ''));
  });

  test('every retrieve helper lists the same path with an ID filter and returns the match', async () => {
    let checked = 0;
    for (const meta of entries.filter((m) => m.name === 'list')) {
      const api = fakeFetch(() => json({ data: [{ Id: 'p0' }], next_page_path: null }));
      const client = testClient(api.fetch);
      let target: Obj = client as unknown as Obj;
      for (const part of meta.resource.split('.')) target = target[part] as Obj;
      const hasRealRetrieve = entries.some((m) => m.resource === meta.resource && m.name === 'retrieve');
      if (typeof target.retrieve !== 'function' || hasRealRetrieve) continue;
      const record = await (target.retrieve as (id: string) => PromiseLike<unknown>).call(target, 'p0');
      expect(record).toEqual({ Id: 'p0' });
      const url = new URL(api.calls[0]?.url ?? '');
      expect(url.pathname).toBe(`/api/v0${rawById.get(meta.id)?.path}`);
      expect(api.calls[0]?.method).toBe('GET');
      checked++;
    }
    expect(checked).toBe(27);
  });
});
