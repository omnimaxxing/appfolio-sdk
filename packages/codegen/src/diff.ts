import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listOperations, loadChangelog, loadOverlays, loadSnapshot, type OpenAPIDocument, SPEC_DIR } from './load.ts';
import { applyOverlays, type LoadedOverlay, type MissingTarget } from './overlay.ts';
import { SpecValidationError, validateSpec } from './spec.ts';

type Obj = Record<string, unknown>;

interface FieldInfo {
  type: string;
  enum: string[] | undefined;
  deprecated: boolean;
  description: string;
}
type FieldMap = Map<string, FieldInfo>;

export interface OperationChange {
  key: string;
  operationId: string;
  changes: string[];
  descriptionOnly: boolean;
}

export interface SpecDiff {
  from: string;
  to: string;
  added: { key: string; operationId: string; summary: string }[];
  removed: { key: string; operationId: string; summary: string }[];
  changed: OperationChange[];
  schemasAdded: string[];
  schemasRemoved: string[];
  changelog: { date: string; lines: string[] }[];
  overlayMissing: MissingTarget[];
  validationProblems: string[];
}

const opKey = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, '{}')}`;

function resolve(doc: OpenAPIDocument, node: unknown): Obj | undefined {
  let current = node as Obj | undefined;
  for (let hops = 0; current && typeof current.$ref === 'string' && hops < 20; hops++) {
    current = String(current.$ref)
      .replace(/^#\//, '')
      .split('/')
      .reduce<unknown>((acc, part) => (acc as Obj | undefined)?.[part], doc) as Obj | undefined;
  }
  return current;
}

function isDeprecated(schema: Obj): boolean {
  return schema.deprecated === true || /\bdeprecated\b/i.test(String(schema.description ?? ''));
}

function typeOf(schema: Obj): string {
  if (schema.oneOf) return 'oneOf';
  const base = String(schema.type ?? (schema.properties ? 'object' : 'any'));
  const format = schema.format ? `(${String(schema.format)})` : '';
  return `${base}${format}${schema.nullable ? '|null' : ''}`;
}

/** Flattens a schema into dotted field paths. Resolves $ref, merges allOf, walks arrays as `[]`. */
function flatten(
  doc: OpenAPIDocument,
  node: unknown,
  prefix = '',
  out: FieldMap = new Map(),
  seen = new Set<unknown>(),
): FieldMap {
  const schema = resolve(doc, node);
  if (!schema || seen.has(schema) || prefix.split('.').length > 8) return out;
  const nextSeen = new Set(seen).add(schema);
  if (Array.isArray(schema.allOf)) {
    const { allOf, ...rest } = schema;
    for (const part of allOf as unknown[]) flatten(doc, part, prefix, out, nextSeen);
    if (Object.keys(rest).length) flatten(doc, rest, prefix, out, nextSeen);
    return out;
  }
  if (prefix) {
    out.set(prefix, {
      type: typeOf(schema),
      enum: Array.isArray(schema.enum) ? (schema.enum as unknown[]).map(String) : undefined,
      deprecated: isDeprecated(schema),
      description: String(schema.description ?? ''),
    });
  }
  if (Array.isArray(schema.oneOf)) {
    (schema.oneOf as unknown[]).forEach((part, i) => {
      flatten(doc, part, `${prefix}<${i}>`, out, nextSeen);
    });
  }
  if (schema.items) flatten(doc, schema.items, `${prefix}[]`, out, nextSeen);
  for (const [name, child] of Object.entries((schema.properties as Obj | undefined) ?? {})) {
    flatten(doc, child, prefix ? `${prefix}.${name}` : name, out, nextSeen);
  }
  return out;
}

function compareFields(label: string, before: FieldMap, after: FieldMap, changes: string[]): boolean {
  let descriptionChanged = false;
  for (const [path, field] of after) {
    const old = before.get(path);
    if (!old) {
      changes.push(`${label}: added \`${path}\` (${field.type})`);
      continue;
    }
    if (old.type !== field.type) changes.push(`${label}: \`${path}\` type ${old.type} → ${field.type}`);
    const oldEnum = new Set(old.enum ?? []);
    const newEnum = new Set(field.enum ?? []);
    const addedValues = [...newEnum].filter((v) => !oldEnum.has(v));
    const removedValues = [...oldEnum].filter((v) => !newEnum.has(v));
    if (addedValues.length)
      changes.push(`${label}: \`${path}\` enum + ${addedValues.map((v) => `\`${v}\``).join(', ')}`);
    if (removedValues.length) {
      changes.push(`${label}: \`${path}\` enum − ${removedValues.map((v) => `\`${v}\``).join(', ')}`);
    }
    if (!old.deprecated && field.deprecated) changes.push(`${label}: \`${path}\` newly deprecated`);
    if (old.description !== field.description) descriptionChanged = true;
  }
  for (const path of before.keys()) if (!after.has(path)) changes.push(`${label}: removed \`${path}\``);
  return descriptionChanged;
}

function filterSchema(op: Obj): Obj | undefined {
  const params = (op.parameters as Obj[] | undefined) ?? [];
  return params.find((p) => p.name === 'filters')?.schema as Obj | undefined;
}

function bodySchema(doc: OpenAPIDocument, op: Obj): { contentType: string | undefined; schema: unknown } {
  const body = resolve(doc, op.requestBody);
  const content = (body?.content as Record<string, Obj> | undefined) ?? {};
  const contentType = Object.keys(content)[0];
  return { contentType, schema: contentType ? content[contentType]?.schema : undefined };
}

function successSchema(doc: OpenAPIDocument, op: Obj): { status: string | undefined; schema: unknown } {
  const responses = (op.responses as Record<string, Obj>) ?? {};
  const status = Object.keys(responses).find((code) => code.startsWith('2'));
  const response = resolve(doc, responses[status ?? '']);
  return { status, schema: ((response?.content as Obj | undefined)?.['application/json'] as Obj | undefined)?.schema };
}

function compareOperation(
  oldDoc: OpenAPIDocument,
  newDoc: OpenAPIDocument,
  a: Obj,
  b: Obj,
  oldPath: string,
  newPath: string,
) {
  const changes: string[] = [];
  let descriptionChanged = false;
  if (oldPath !== newPath) changes.push(`path parameters renamed: \`${oldPath}\` → \`${newPath}\``);
  if (a.operationId !== b.operationId)
    changes.push(`operationId \`${String(a.operationId)}\` → \`${String(b.operationId)}\``);
  if (!a.deprecated && b.deprecated) changes.push('operation newly deprecated');
  if (a.deprecated && !b.deprecated) changes.push('operation no longer deprecated');
  if (a.summary !== b.summary || a.description !== b.description) descriptionChanged = true;

  const paramNames = (op: Obj) =>
    new Set(
      ((op.parameters as Obj[] | undefined) ?? [])
        .filter((p) => p.in !== 'path')
        .map((p) => `${String(p.in)}:${String(p.name)}`),
    );
  const pa = paramNames(a);
  const pb = paramNames(b);
  for (const name of pb) if (!pa.has(name)) changes.push(`parameter added: \`${name}\``);
  for (const name of pa) if (!pb.has(name)) changes.push(`parameter removed: \`${name}\``);

  const fa = filterSchema(a);
  const fb = filterSchema(b);
  if (fa || fb) {
    if (fa?.description !== fb?.description) changes.push('filters: description changed (check required-filter prose)');
    descriptionChanged =
      compareFields('filters', flatten(oldDoc, fa), flatten(newDoc, fb), changes) || descriptionChanged;
  }
  const ba = bodySchema(oldDoc, a);
  const bb = bodySchema(newDoc, b);
  if (ba.contentType !== bb.contentType) changes.push(`request content type ${ba.contentType} → ${bb.contentType}`);
  descriptionChanged =
    compareFields('request', flatten(oldDoc, ba.schema), flatten(newDoc, bb.schema), changes) || descriptionChanged;

  const ra = successSchema(oldDoc, a);
  const rb = successSchema(newDoc, b);
  if (ra.status !== rb.status) changes.push(`success status ${ra.status} → ${rb.status}`);
  descriptionChanged =
    compareFields('response', flatten(oldDoc, ra.schema), flatten(newDoc, rb.schema), changes) || descriptionChanged;

  const codesA = Object.keys((a.responses as Obj) ?? {})
    .sort()
    .join(',');
  const codesB = Object.keys((b.responses as Obj) ?? {})
    .sort()
    .join(',');
  if (codesA !== codesB) changes.push(`response codes [${codesA}] → [${codesB}]`);
  return { changes, descriptionOnly: changes.length === 0 && descriptionChanged };
}

/** Changelog sections (`### MM/DD/YYYY`) dated after `from` and up to `to`. */
export function changelogBetween(markdown: string | undefined, from: string, to: string): SpecDiff['changelog'] {
  if (!markdown) return [];
  const out: SpecDiff['changelog'] = [];
  let current: { date: string; lines: string[] } | undefined;
  for (const line of markdown.split('\n')) {
    const heading = /^###\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(line);
    if (heading) {
      const [, m, d, y] = heading;
      const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      current = iso > from && iso <= to ? { date: iso, lines: [] } : undefined;
      if (current) out.push(current);
    } else if (/^#{1,2}\s/.test(line)) {
      current = undefined;
    } else if (current && line.trim()) {
      current.lines.push(line.trim());
    }
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

export function diffSpecs(
  from: string,
  to: string,
  oldDoc: OpenAPIDocument,
  newDoc: OpenAPIDocument,
  options: { changelog?: string | undefined; overlays?: LoadedOverlay[] } = {},
): SpecDiff {
  const index = (doc: OpenAPIDocument) =>
    new Map(listOperations(doc).map(({ path, method, op }) => [opKey(method, path), { path, op }]));
  const before = index(oldDoc);
  const after = index(newDoc);
  const brief = (key: string, op: Obj) => ({
    key,
    operationId: String(op.operationId ?? ''),
    summary: String(op.summary ?? ''),
  });

  const added = [...after].filter(([key]) => !before.has(key)).map(([key, { op }]) => brief(key, op));
  const removed = [...before].filter(([key]) => !after.has(key)).map(([key, { op }]) => brief(key, op));
  const changed: OperationChange[] = [];
  for (const [key, b] of after) {
    const a = before.get(key);
    if (!a) continue;
    const result = compareOperation(oldDoc, newDoc, a.op, b.op, a.path, b.path);
    if (result.changes.length || result.descriptionOnly) {
      changed.push({ key, operationId: String(b.op.operationId ?? ''), ...result });
    }
  }
  const oldSchemas = new Set(Object.keys(oldDoc.components?.schemas ?? {}));
  const newSchemas = new Set(Object.keys(newDoc.components?.schemas ?? {}));

  let overlayMissing: MissingTarget[] = [];
  let validationProblems: string[] = [];
  if (options.overlays) {
    const applied = applyOverlays(newDoc, options.overlays, { onMissingTarget: 'collect' });
    overlayMissing = applied.missing;
    try {
      validateSpec(applied.document);
    } catch (error) {
      if (error instanceof SpecValidationError) validationProblems = error.problems;
      else throw error;
    }
  }

  const byKey = <T extends { key: string }>(list: T[]) =>
    list.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return {
    from,
    to,
    added: byKey(added),
    removed: byKey(removed),
    changed: byKey(changed),
    schemasAdded: [...newSchemas].filter((s) => !oldSchemas.has(s)).sort(),
    schemasRemoved: [...oldSchemas].filter((s) => !newSchemas.has(s)).sort(),
    changelog: changelogBetween(options.changelog, from, to),
    overlayMissing,
    validationProblems,
  };
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export function renderDiff(diff: SpecDiff): string {
  const structural = diff.changed.filter((c) => !c.descriptionOnly);
  const descriptionOnly = diff.changed.filter((c) => c.descriptionOnly);
  const lines: string[] = [
    `# Spec diff: ${diff.from} → ${diff.to}`,
    '',
    '<!-- Generated by `pnpm spec:diff`. Do not edit. -->',
    '',
    '## Summary',
    '',
    '| | Count |',
    '|---|---|',
    `| Operations added | ${diff.added.length} |`,
    `| Operations removed | ${diff.removed.length} |`,
    `| Operations changed | ${structural.length} |`,
    `| Description-only changes | ${descriptionOnly.length} |`,
    `| Component schemas added / removed | ${diff.schemasAdded.length} / ${diff.schemasRemoved.length} |`,
    `| Changelog entries in range | ${diff.changelog.length} |`,
    `| Overlay targets that no longer match | ${diff.overlayMissing.length} |`,
    `| Build validation problems | ${diff.validationProblems.length} |`,
    '',
  ];
  const opTable = (title: string, rows: SpecDiff['added']) => {
    lines.push(`## ${title}`, '');
    if (!rows.length) return void lines.push('None.', '');
    lines.push('| Operation | operationId | Summary |', '|---|---|---|');
    for (const row of rows) lines.push(`| \`${row.key}\` | \`${row.operationId}\` | ${cell(row.summary)} |`);
    lines.push('');
  };
  opTable('Operations added', diff.added);
  opTable('Operations removed', diff.removed);

  lines.push('## Operations changed', '');
  if (!structural.length) lines.push('None.', '');
  for (const change of structural) {
    lines.push(`### \`${change.key}\` (${change.operationId})`, '');
    for (const item of change.changes) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('## Description-only changes', '');
  lines.push(descriptionOnly.length ? descriptionOnly.map((c) => `\`${c.key}\``).join(', ') : 'None.', '');

  lines.push('## Component schemas', '');
  lines.push(`Added: ${diff.schemasAdded.length ? diff.schemasAdded.map((s) => `\`${s}\``).join(', ') : 'none'}.`, '');
  lines.push(
    `Removed: ${diff.schemasRemoved.length ? diff.schemasRemoved.map((s) => `\`${s}\``).join(', ') : 'none'}.`,
    '',
  );

  lines.push(`## AppFolio changelog entries after ${diff.from}, up to ${diff.to}`, '');
  if (!diff.changelog.length) lines.push('None (or no changelog shipped with the newer snapshot).', '');
  for (const entry of diff.changelog) {
    lines.push(`**${entry.date}**`, '');
    for (const line of entry.lines) lines.push(line.startsWith('-') ? line : `- ${line}`);
    lines.push('');
  }

  lines.push(`## Overlay breakage against ${diff.to}`, '');
  if (!diff.overlayMissing.length) lines.push('Every overlay target still matches.', '');
  for (const miss of diff.overlayMissing) {
    lines.push(
      `- \`${miss.file}\` action #${miss.actionIndex}: \`${miss.target}\`${miss.description ? ` (${cell(miss.description)})` : ''}`,
    );
  }
  if (diff.overlayMissing.length) lines.push('');
  lines.push('## Build validation after applying overlays', '');
  if (!diff.validationProblems.length) lines.push('Clean.', '');
  for (const problem of diff.validationProblems) lines.push(`- ${problem}`);
  if (diff.validationProblems.length) lines.push('');
  return `${lines.join('\n').trimEnd()}\n`;
}

export function runSpecDiff(from: string, to: string): string {
  const diff = diffSpecs(from, to, loadSnapshot(from), loadSnapshot(to), {
    changelog: loadChangelog(to),
    overlays: loadOverlays(),
  });
  const dir = join(SPEC_DIR, 'diffs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${from}__${to}.md`);
  writeFileSync(file, renderDiff(diff));
  return file;
}
