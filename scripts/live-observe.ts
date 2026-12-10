/**
 * `pnpm test:live`: read-only live verification.
 *
 * 1. Runs `appfolio-sdk doctor` (one zero-row GET per list endpoint) → spec/observed/<date>/doctor.json.
 * 2. For every reachable GET, fetches ONE small page and records the response's STRUCTURE: field paths, JSON types,
 *    how often each is present or null, the raw envelope (bare array, `{ data }`, `next_page_path`), and the format
 *    class of date/amount/id strings (`uuid`, `MM/DD/YYYY`, `#,###.##`). Never values or anything derived from them.
 * 3. Probes open questions (error body shapes, filter boundaries, default page size, bills' default approval filter).
 *    Probes keep record values in memory only and write booleans, counts and AppFolio's own error text.
 *
 * GET only: nothing here can write. Writes spec/observed/<date>/{doctor,probes,<operationId>}.json and REPORT.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run as cli, probeFilters } from '../packages/appfolio/src/bin/cli.ts';
import type { OperationMeta } from '../packages/appfolio/src/core/operation.ts';
import { operations } from '../packages/appfolio/src/generated/operations.ts';
import { schemas } from '../packages/appfolio/src/generated/schemas.ts';
import { AppFolio, formatDate } from '../packages/appfolio/src/index.ts';
import { privateSpecDir } from '../packages/codegen/src/load.ts';

const root = resolve(import.meta.dirname, '..');
for (const file of ['.env.local', '.env']) {
  try {
    process.loadEnvFile(join(root, file));
  } catch {
    // optional
  }
}
const date = new Date().toLocaleDateString('en-CA'); // local YYYY-MM-DD
// Observations are private (structure and counts from a real database): the companion repo's spec/observed.
const outDir = join(privateSpecDir(), 'observed', date);
mkdirSync(outDir, { recursive: true });

const metas = Object.values(operations) as OperationMeta[];
const gets = metas.filter((m) => m.method === 'GET');
const PAGE = 25;
const budget = gets.length + 5 + gets.length + 20;
console.log(
  `Request budget: at most ~${budget} requests (doctor ${gets.length}, seeds 5, observations ≤ ${gets.length}, probes ≤ 20). AppFolio allows 4,096/hour; the plan caps a run at 600.`,
);

// ---------------------------------------------------------------- 1. doctor

const doctorLines: string[] = [];
await cli(['doctor', '--json'], { stdout: (line) => doctorLines.push(line), env: process.env, cwd: root });
const doctorRun = JSON.parse(doctorLines.join('\n')) as {
  auth: string;
  results: { operation: string; path: string; status: string; httpStatus?: number; detail: string }[];
};
writeFileSync(
  join(outDir, 'doctor.json'),
  `${JSON.stringify({ date, auth: doctorRun.auth, note: 'appfolio-sdk doctor --json against the production database (read-only zero-row probes). Database ID omitted.', results: doctorRun.results }, null, 2)}\n`,
);
const reachable = new Set(doctorRun.results.filter((r) => r.status === 'ok').map((r) => r.operation));
const notEntitled = doctorRun.results.filter((r) => r.status === 'not_entitled');
console.log(`doctor: ${reachable.size} reachable, ${notEntitled.length} not entitled`);

// ---------------------------------------------------------------- recording fetch (structure only)

type BodyShape =
  | { kind: 'empty' }
  | { kind: 'text'; sample: string }
  | { kind: 'array'; length: number }
  | {
      kind: 'object';
      keys: string[];
      data?: string;
      nextPagePath?: { value: 'null' | 'string'; apiV0Prefix?: boolean; params?: string[] };
      message?: string;
    };
interface Captured {
  status: number;
  contentType: string;
  requestParams: string[];
  body: BodyShape;
  headers: string[];
  rateHeaders: Record<string, string>;
}
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const paramNames = (search: string) => [...new URLSearchParams(search).keys()].map((k) => decodeURIComponent(k)).sort();

function bodyShape(text: string, status: number): BodyShape {
  if (!text.trim()) return { kind: 'empty' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: 'text', sample: text.slice(0, 120).replace(UUID, '<uuid>') };
  }
  if (Array.isArray(json)) return { kind: 'array', length: json.length };
  if (!json || typeof json !== 'object') return { kind: 'text', sample: typeof json };
  const object = json as Record<string, unknown>;
  const shape: BodyShape = { kind: 'object', keys: Object.keys(object).sort() };
  if ('data' in object)
    shape.data = Array.isArray(object.data) ? 'array' : object.data === null ? 'null' : typeof object.data;
  if ('next_page_path' in object) {
    const next = object.next_page_path;
    shape.nextPagePath =
      typeof next === 'string'
        ? { value: 'string', apiV0Prefix: next.startsWith('/api/v0/'), params: paramNames(next.split('?')[1] ?? '') }
        : { value: 'null' };
  }
  // AppFolio's own error text, only for errors (our probes use synthetic IDs; any UUID is masked anyway).
  if (status >= 400 && typeof object.message === 'string') shape.message = object.message.replace(UUID, '<uuid>');
  return shape;
}

const captured: Captured[] = [];
const recordingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  // Never inspect the token endpoint (its body is a token).
  if (!url.pathname.startsWith('/api/v0/')) return response;
  const text = await response.clone().text();
  const headers = [...response.headers.keys()].sort();
  const rateHeaders = Object.fromEntries(
    [...response.headers].filter(([name]) => /rate|retry-after|idempotent/i.test(name)),
  );
  captured.push({
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    requestParams: paramNames(url.search),
    body: bodyShape(text, response.status),
    headers,
    rateHeaders,
  });
  return response;
};

const appfolio = new AppFolio({ logLevel: 'warn', maxRetryAfter: 300, fetch: recordingFetch });

// ---------------------------------------------------------------- structure observation (no values)

interface FieldStats {
  types: Record<string, number>;
  present: number;
  nulls: number;
  /** Format classes of strings for date/amount/id fields only (see `shape()`). */
  shapes?: Record<string, number>;
}

/**
 * The format class of a string, never anything derived from its characters: `uuid`, `YYYY-MM-DD`, `MM/DD/YYYY`,
 * `YYYY-MM-DDTHH:MM:SSZ`, a decimal pattern without magnitude (`#,###.##`, `-#.#`), `ZIP`, `(empty)`, `(text)`, `(other)`.
 */
function shape(value: string): string {
  if (value === '') return '(empty)';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return 'uuid';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'YYYY-MM-DD';
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(value)) return 'MM/DD/YYYY';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return 'YYYY-MM-DDTHH:MM:SSZ';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:\d{2}|Z)$/.test(value)) return 'date-time (other)';
  const decimal = /^(-)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(value);
  if (decimal)
    return `${decimal[1] ?? ''}${decimal[2]?.includes(',') ? '#,###' : '#'}${decimal[3] ? `.${'#'.repeat(decimal[3].length)}` : ''}`;
  if (/^\d{5}(-\d{4})?$/.test(value)) return 'ZIP';
  return value.length > 48 || /\s/.test(value) ? '(text)' : '(other)';
}

function observe(records: unknown[], shapeFields: Set<string>): Record<string, FieldStats> {
  const stats: Record<string, FieldStats> = {};
  const visit = (value: unknown, path: string, depth: number) => {
    if (depth > 6) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, `${path}[]`, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        const p = path ? `${path}.${key}` : key;
        stats[p] ??= { types: {}, present: 0, nulls: 0 };
        const s = stats[p];
        s.present++;
        const type = child === null ? 'null' : Array.isArray(child) ? 'array' : typeof child;
        s.types[type] = (s.types[type] ?? 0) + 1;
        if (child === null) s.nulls++;
        if (typeof child === 'string' && shapeFields.has(p.replace(/\[\]/g, ''))) {
          s.shapes ??= {};
          const sh = shape(child);
          s.shapes[sh] = (s.shapes[sh] ?? 0) + 1;
        }
        visit(child, p, depth + 1);
      }
    }
  };
  for (const record of records) visit(record, '', 0);
  return stats;
}

interface SpecField {
  types: string[];
  format?: string;
  wireFormat?: string;
}

/** Flattens a generated JSON Schema into field paths matching `observe()`. */
function flattenSchema(
  schema: Record<string, unknown>,
  prefix = '',
  out = new Map<string, SpecField>(),
): Map<string, SpecField> {
  if (Array.isArray(schema.anyOf)) {
    for (const option of schema.anyOf as Record<string, unknown>[]) flattenSchema(option, prefix, out);
    return out;
  }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  for (const [key, child] of Object.entries(props ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    const options = Array.isArray(child.anyOf) ? (child.anyOf as Record<string, unknown>[]) : [child];
    const types = new Set<string>();
    let format: string | undefined;
    let wireFormat: string | undefined;
    for (const o of options) {
      const t = o.type;
      for (const tt of Array.isArray(t) ? t : t ? [t] : o.enum ? ['enum'] : ['any']) types.add(String(tt));
      if (typeof o.format === 'string') format = o.format;
      if (typeof o['x-sdk-wire-format'] === 'string') wireFormat = o['x-sdk-wire-format'];
      const kinds = Array.isArray(o.type) ? (o.type as string[]) : [o.type];
      if (kinds.includes('object') || o.properties) flattenSchema(o, path, out);
      if (kinds.includes('array') && o.items) flattenSchema(o.items as Record<string, unknown>, `${path}[]`, out);
    }
    out.set(path, { types: [...types], ...(format ? { format } : {}), ...(wireFormat ? { wireFormat } : {}) });
  }
  return out;
}

const JSON_TYPES: Record<string, string[]> = {
  string: ['string', 'enum'],
  number: ['number', 'integer'],
  boolean: ['boolean'],
  object: ['object', 'any'],
  array: ['array'],
  null: ['null'],
};

// ---------------------------------------------------------------- seeds for required filters

const seeds: Record<string, string[]> = {};
async function seed(
  name: string,
  meta: OperationMeta,
  filters: Record<string, unknown>,
  pick: (r: Record<string, unknown>) => unknown,
) {
  if (!reachable.has(meta.id)) return;
  const page = await appfolio._transport.list<Record<string, unknown>>(meta, {
    filters: filters as never,
    ...(meta.pagination?.sizeSettable ? { page: { size: PAGE } } : {}),
  });
  seeds[name] = [...new Set(page.data.map(pick).filter((v): v is string => typeof v === 'string'))].slice(0, 5);
}
const EPOCH = AppFolio.EPOCH;
await seed('PropertyId', operations.getProperties, { LastUpdatedAtFrom: EPOCH }, (r) => r.Id);
await seed('UnitId', operations.getUnits, { LastUpdatedAtFrom: EPOCH }, (r) => r.Id);
await seed('OwnerId', operations.getOwners, { LastUpdatedAtFrom: EPOCH }, (r) => r.Id);
await seed('WorkOrderId', operations.getWorkOrders, { LastUpdatedAtFrom: EPOCH }, (r) => r.Id);
await seed('OccupancyId', operations.getTenants, { LastUpdatedAtFrom: EPOCH }, (r) => r.OccupancyId);

const today = new Date();
const from = formatDate(new Date(today.getTime() - 60 * 86_400_000));
function valueFor(name: string): unknown {
  if (/^(LastUpdatedAtFrom|CreatedAtFrom|SubmittedAtFrom|CreatedAt)$/.test(name)) return EPOCH;
  if (name === 'DateFrom') return from;
  if (name === 'DateTo') return formatDate(today);
  return seeds[name]?.length ? seeds[name] : undefined;
}
function filtersFor(meta: OperationMeta): Record<string, unknown> | undefined {
  const groups = meta.requiredFilters ?? [];
  if (!groups.length) return {};
  for (const group of [...groups].sort((a, b) => Number(a.includes('Id')) - Number(b.includes('Id')))) {
    const entries = group.map((name) => [name, valueFor(name)] as const);
    if (entries.every(([, v]) => v !== undefined)) {
      const filters = Object.fromEntries(
        entries.map(([n, v]) => [n, meta.multiFilters?.includes(n) || !Array.isArray(v) ? v : (v as string[])[0]]),
      );
      if (meta.id === 'getGlDetail') filters.AccountingBasis = 'Accrual';
      return filters;
    }
  }
  return undefined;
}

function envelopeLabel(body: BodyShape | undefined): string {
  if (!body) return '?';
  if (body.kind === 'array') return 'bare array';
  if (body.kind !== 'object') return body.kind;
  if (body.data === 'array') return body.nextPagePath ? '{ data[], next_page_path }' : '{ data[] }';
  if (body.data) return `{ data: ${body.data} }`;
  return 'object';
}

// ---------------------------------------------------------------- 2. observe every reachable GET

const report: string[] = [];
const kept: Record<string, Record<string, unknown>[]> = {}; // in memory only, for probes
interface Summary {
  op: string;
  records: number;
  envelope: string;
  extra: number;
  unseen: number;
  typeMismatches: number;
  unexpectedNulls: number;
  nullFields: number;
  formatIssues: number;
  note: string;
}
const summary: Summary[] = [];
const empty = {
  records: 0,
  envelope: '',
  extra: 0,
  unseen: 0,
  typeMismatches: 0,
  unexpectedNulls: 0,
  nullFields: 0,
  formatIssues: 0,
};
for (const meta of gets.filter((m) => reachable.has(m.id))) {
  const label = `${meta.id} (${meta.path})`;
  let records: unknown[] = [];
  let note = '';
  const mark = captured.length;
  try {
    if (meta.unwrapData) {
      if (!seeds.OwnerId?.[0]) throw new Error('no owner id to probe');
      records = [await appfolio._transport.request(meta, { pathArgs: [seeds.OwnerId[0]] })];
    } else {
      const filters = filtersFor(meta);
      if (!filters) {
        summary.push({ op: label, ...empty, note: 'skipped: no usable value for its required filter (e.g. a job Id)' });
        continue;
      }
      const page = await appfolio._transport.list(meta, {
        filters: filters as never,
        ...(meta.pagination?.sizeSettable ? { page: { size: PAGE } } : {}),
      });
      records = page.data;
      if (page.hasNextPage()) note = 'more pages exist (one page observed)';
    }
  } catch (error) {
    summary.push({
      op: label,
      ...empty,
      note: `error: ${error instanceof Error ? error.message.replace(UUID, '<uuid>').slice(0, 160) : String(error)}`,
    });
    continue;
  }
  kept[meta.id] = records as Record<string, unknown>[];
  const response = captured.slice(mark).find((c) => c.status === 200);
  const envelope = envelopeLabel(response?.body);
  const schema = meta.responseType ? schemas[meta.responseType] : undefined;
  const spec = schema ? flattenSchema(schema) : new Map<string, SpecField>();
  // Shapes only for date/amount/id formats. Never emails, URLs, phones or names: even masked shapes derive from personal data.
  const SHAPED_FORMATS = new Set(['date', 'date-time', 'uuid', 'decimal', 'float']);
  const shapeFields = new Set(
    [...spec]
      .filter(([, f]) => (f.format !== undefined && SHAPED_FORMATS.has(f.format)) || f.wireFormat)
      .map(([p]) => p.replace(/\[\]/g, '')),
  );
  for (const p of spec.keys()) {
    if (/(Date|On|At|Amount|Balance|Debit|Credit|Rent|Price|Total)$/.test(p) && !/Email|Url|URL|Phone|Name/.test(p)) {
      shapeFields.add(p.replace(/\[\]/g, ''));
    }
  }
  const stats = observe(records, shapeFields);
  writeFileSync(
    join(outDir, `${meta.id}.json`),
    `${JSON.stringify({ operation: meta.id, path: meta.path, observedAt: date, records: records.length, envelope: response?.body, requestParams: response?.requestParams, note, fields: stats }, null, 2)}\n`,
  );

  const extra = Object.keys(stats).filter(
    (p) => !spec.has(p) && !Object.keys(stats).some((q) => p.startsWith(`${q}.`) && !spec.has(q)),
  );
  const unseen = records.length ? [...spec.keys()].filter((p) => !stats[p] && !p.includes('[]')) : [];
  const typeMismatches: string[] = [];
  const unexpectedNulls: string[] = [];
  const nullFields = Object.entries(stats)
    .filter(([, s]) => s.nulls > 0)
    .map(([p, s]) => `${p} (${s.nulls}/${s.present})`);
  const formatIssues: string[] = [];
  for (const [p, s] of Object.entries(stats)) {
    const f = spec.get(p);
    if (!f) continue;
    for (const t of Object.keys(s.types)) {
      if (t === 'null') {
        if (!f.types.includes('null')) unexpectedNulls.push(`${p} (${s.nulls}/${s.present})`);
      } else if (!f.types.some((st) => JSON_TYPES[t]?.includes(st)) && !f.types.includes('any')) {
        typeMismatches.push(`${p}: spec ${f.types.join('|')}, saw ${t} ×${s.types[t]}`);
      }
    }
    for (const sh of Object.keys(s.shapes ?? {})) {
      const want =
        f.wireFormat === 'MM/DD/YYYY'
          ? ['MM/DD/YYYY']
          : f.format === 'date'
            ? ['YYYY-MM-DD']
            : f.format === 'date-time'
              ? ['YYYY-MM-DDTHH:MM:SSZ', 'date-time (other)']
              : f.format === 'uuid'
                ? ['uuid']
                : undefined;
      if (want && sh !== '(empty)' && !want.includes(sh))
        formatIssues.push(`${p}: spec ${f.wireFormat ?? f.format}, saw "${sh}" ×${s.shapes?.[sh]}`);
    }
  }
  summary.push({
    op: label,
    records: records.length,
    envelope,
    extra: extra.length,
    unseen: unseen.length,
    typeMismatches: typeMismatches.length,
    unexpectedNulls: unexpectedNulls.length,
    nullFields: nullFields.length,
    formatIssues: formatIssues.length,
    note,
  });
  report.push(
    `### ${label}`,
    '',
    `Records observed: ${records.length}${note ? ` (${note})` : ''}. Envelope: ${envelope}.`,
    '',
  );
  const list = (title: string, items: string[]) => {
    if (items.length)
      report.push(
        `- **${title}** (${items.length}): ${items
          .slice(0, 40)
          .map((i) => `\`${i}\``)
          .join(', ')}${items.length > 40 ? ', …' : ''}`,
      );
  };
  list('Fields not in the spec', extra);
  list('Type mismatches', typeMismatches);
  list('Nulls where the generated types are not nullable', unexpectedNulls);
  list('Format mismatches', formatIssues);
  list('Fields seen null', nullFields);
  list('Spec fields never returned (not granted, or empty)', unseen);
  report.push('');
}

// ---------------------------------------------------------------- 3. probes (booleans and counts only)

const probes: Record<string, unknown> = {};
function lastError(mark: number): Captured | undefined {
  return captured
    .slice(mark)
    .filter((c) => c.status >= 400)
    .pop();
}
function errorShape(c: Captured | undefined) {
  if (!c) return { error: 'no error response captured' };
  return { status: c.status, contentType: c.contentType, body: c.body };
}
async function probe(name: string, fn: () => Promise<unknown>) {
  try {
    probes[name] = await fn();
  } catch (error) {
    const e = error as { constructor?: { name?: string }; status?: number; message?: string };
    probes[name] = { threw: e.constructor?.name, status: e.status, message: e.message?.replace(UUID, '<uuid>') };
  }
}
async function expectError(call: () => Promise<unknown>) {
  const mark = captured.length;
  try {
    await call();
    return { unexpected: 'succeeded' };
  } catch (error) {
    return { sdkError: (error as Error).constructor.name, ...errorShape(lastError(mark)) };
  }
}
const NOWHERE = '00000000-0000-4000-8000-000000000000';

// Error body shapes.
await probe('error.422 (nil UUID in a filter)', () =>
  expectError(() =>
    appfolio._transport.list(operations.getVendors, {
      filters: { Id: '00000000-0000-0000-0000-000000000000' } as never,
    }),
  ),
);
if (reachable.has('getOwner')) {
  await probe('error.404 (retrieve a nonexistent ID)', () =>
    expectError(() => appfolio._transport.request(operations.getOwner, { pathArgs: [NOWHERE] })),
  );
}
if (reachable.has('listUnitAttachments')) {
  await probe('error.404 (list under a nonexistent parent)', () =>
    expectError(() =>
      appfolio._transport.list(operations.listUnitAttachments, { filters: { UnitId: NOWHERE } as never }),
    ),
  );
}
const forbidden = metas.find((m) => m.id === notEntitled[0]?.operation);
if (forbidden) {
  await probe(`error.403 (not entitled: ${forbidden.path})`, () =>
    expectError(() => appfolio._transport.list(forbidden, { filters: probeFilters(forbidden) as never })),
  );
}
await probe('error.401 (invalid bearer token)', () => {
  const badAuth: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!url.pathname.startsWith('/api/v0/')) return recordingFetch(input, init);
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer invalid-token-for-probe');
    return recordingFetch(input, { ...init, headers });
  };
  const client = new AppFolio({ logLevel: 'off', maxRetries: 0, fetch: badAuth });
  return expectError(() => client._transport.list(operations.getVendors, { filters: { Id: NOWHERE } as never }));
});

// LastUpdatedAtFrom boundary: which offsets from a record's own LastUpdatedAt still return it?
// (-1s returning it proves the timezone is read correctly; 0 tells inclusive vs exclusive.)
await probe('LastUpdatedAtFrom boundary (vendors)', async () => {
  const sample = (kept.getVendors ?? [])
    .filter((r) => typeof r.Id === 'string' && typeof r.LastUpdatedAt === 'string')
    .slice(0, 3);
  const offsets: Record<string, number> = { '-1s': -1000, '0': 0, '+1s': 1000 };
  const returned: Record<string, number> = { '-1s': 0, '0': 0, '+1s': 0 };
  for (const record of sample) {
    for (const [name, ms] of Object.entries(offsets)) {
      const page = await appfolio._transport.list<Record<string, unknown>>(operations.getVendors, {
        filters: {
          Id: [record.Id],
          LastUpdatedAtFrom: new Date(Date.parse(record.LastUpdatedAt as string) + ms),
        } as never,
      });
      if (page.data.some((r) => r.Id === record.Id)) returned[name] = (returned[name] ?? 0) + 1;
    }
  }
  return { samples: sample.length, returnedWithFilterAtOffsetFromLastUpdatedAt: returned };
});

// gl_details date bounds: does DateFrom = DateTo = a row's date return that row?
await probe('gl_details DateFrom/DateTo inclusive', async () => {
  const row = (kept.getGlDetail ?? []).find(
    (r) => typeof r.Date === 'string' && /^\d\d\/\d\d\/\d{4}$/.test(r.Date) && typeof r.PropertyId === 'string',
  );
  if (!row) return { skipped: 'no gl_details row with a Date' };
  const [mm, dd, yyyy] = (row.Date as string).split('/');
  const day = `${yyyy}-${mm}-${dd}`;
  const page = await appfolio._transport.list<Record<string, unknown>>(operations.getGlDetail, {
    filters: { PropertyId: [row.PropertyId], DateFrom: day, DateTo: day, AccountingBasis: 'Accrual' } as never,
  });
  return {
    sameDayRangeReturnsTheRow: page.data.some((r) => r.LineItemId === row.LineItemId),
    rowsOnThatDay: page.data.length,
  };
});

// Default page size when page[size] is not sent.
await probe('default page size (vendors, no page[size])', async () => {
  const page = await appfolio._transport.list(operations.getVendors, {
    filters: { LastUpdatedAtFrom: EPOCH } as never,
  });
  return { records: page.data.length, hasNextPage: page.hasNextPage() };
});

// Bills: does the list exclude unapproved bills unless ApprovalStatus is sent?
await probe('bills ApprovalStatus default', async () => {
  const all = await appfolio._transport.list<Record<string, unknown>>(operations.getBills, {
    filters: { LastUpdatedAtFrom: EPOCH, ApprovalStatus: 'All' } as never,
    page: { size: 200 },
  });
  const statuses = [...new Set(all.data.map((b) => String(b.ApprovalStatus)))].sort();
  const pending = all.data.find((b) => b.ApprovalStatus !== 'Approved' && typeof b.Id === 'string');
  const approved = all.data.find((b) => b.ApprovalStatus === 'Approved' && typeof b.Id === 'string');
  const returnedWithoutFilter = async (bill: Record<string, unknown> | undefined) => {
    if (!bill) return 'no sample';
    const page = await appfolio._transport.list<Record<string, unknown>>(operations.getBills, {
      filters: { Id: [bill.Id] } as never,
    });
    return page.data.some((b) => b.Id === bill.Id);
  };
  return {
    statusesSeen: statuses,
    unapprovedReturnedWithoutApprovalStatus: await returnedWithoutFilter(pending),
    approvedReturnedWithoutApprovalStatus: await returnedWithoutFilter(approved),
  };
});

const okResponse = captured.find((c) => c.status === 200);
probes['response headers (a 200 list response)'] = { names: okResponse?.headers, rateLimit: okResponse?.rateHeaders };
probes.requestsCaptured = captured.length;
writeFileSync(join(outDir, 'probes.json'), `${JSON.stringify(probes, null, 2)}\n`);

// ---------------------------------------------------------------- report

const table = summary.map(
  (s) =>
    `| ${s.op} | ${s.records} | ${s.envelope} | ${s.extra} | ${s.typeMismatches} | ${s.unexpectedNulls} | ${s.nullFields} | ${s.formatIssues} | ${s.unseen} | ${s.note} |`,
);
const entitlement = doctorRun.results.map(
  (r) => `| \`${r.path}\` | ${r.status === 'ok' ? 'reachable' : r.status === 'not_entitled' ? '403' : r.detail} |`,
);
writeFileSync(
  join(outDir, 'REPORT.md'),
  `# Live observations ${date}

Generated by \`pnpm test:live\` (scripts/live-observe.ts). Production database, read-only. One page (≤ ${PAGE} rows
where the page size is settable) per reachable endpoint. Structure only: no values were recorded. Sensitive fields are
stripped by the SDK before observation, so they never appear here. ${captured.length} API requests plus doctor's
${doctorRun.results.length}.

"Unexpected nulls" compares against the generated types; "Fields seen null" counts every field that came back null.

| Operation | Records | Envelope | Not in spec | Type mismatches | Unexpected nulls | Fields seen null | Format mismatches | Spec fields unseen | Note |
|---|---|---|---|---|---|---|---|---|---|
${table.join('\n')}

## Probes

\`\`\`json
${JSON.stringify(probes, null, 2)}
\`\`\`

## Entitlements (doctor)

| Endpoint | Result |
|---|---|
${entitlement.join('\n')}

## Details

${report.join('\n')}
`,
);
console.log(
  `observed ${summary.filter((s) => s.records > 0).length} endpoints with data; wrote ${join(privateSpecDir(), 'observed', date)}/`,
);
for (const s of summary)
  console.log(
    `  ${s.op.padEnd(56)} ${String(s.records).padStart(4)} rows  ${s.envelope.padEnd(28)} extra ${s.extra}  types ${s.typeMismatches}  nulls ${s.unexpectedNulls}/${s.nullFields}  formats ${s.formatIssues}  ${s.note}`,
  );
console.log(JSON.stringify(probes, null, 2));
