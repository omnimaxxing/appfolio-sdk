import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BUILD_SPEC_PATH,
  currentSnapshotDate,
  listOperations,
  loadOverlays,
  loadSnapshot,
  type OpenAPIDocument,
} from './load.ts';
import { applyOverlays } from './overlay.ts';
import { stableStringify } from './stable-json.ts';

export const METHOD_NAMES = new Set([
  'list',
  'retrieve',
  'create',
  'update',
  'delete',
  'put',
  'bulkCreate',
  'bulkCreateAsync',
  'bulkUpdate',
  'bulkPut',
  'bulkPutAsync',
]);

type Obj = Record<string, unknown>;

export class SpecValidationError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`The built spec has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`);
    this.name = 'SpecValidationError';
    this.problems = problems;
  }
}

function filterNames(op: Obj): string[] {
  const params = (op.parameters as Obj[] | undefined) ?? [];
  const filters = params.find((p) => p.name === 'filters');
  return Object.keys(((filters?.schema as Obj | undefined)?.properties as Obj | undefined) ?? {});
}

function successBody(doc: OpenAPIDocument, op: Obj): Obj | undefined {
  const responses = (op.responses as Record<string, Obj>) ?? {};
  const status = Object.keys(responses).find((code) => code.startsWith('2'));
  const schema = ((responses[status ?? '']?.content as Obj | undefined)?.['application/json'] as Obj | undefined)
    ?.schema as Obj | undefined;
  if (schema?.$ref) {
    const name = String(schema.$ref).split('/').pop() as string;
    return doc.components?.schemas?.[name] as Obj | undefined;
  }
  return schema;
}

/** Checks every invariant the generator relies on. Throws SpecValidationError listing all problems. */
export function validateSpec(doc: OpenAPIDocument): void {
  const problems: string[] = [];
  const names = new Map<string, string>();
  const resources = new Set<string>();
  const ops = listOperations(doc);

  for (const { path, method, op } of ops) {
    const where = `${method.toUpperCase()} ${path}`;
    const resource = op['x-sdk-resource'];
    const methodName = op['x-sdk-method'];
    if (typeof resource !== 'string' || typeof methodName !== 'string') {
      problems.push(`${where}: missing x-sdk-resource / x-sdk-method (add it to 10-naming.overlay.yaml)`);
      continue;
    }
    if (!/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/.test(resource)) {
      problems.push(`${where}: x-sdk-resource "${resource}" must be dotted camelCase`);
    }
    if (!METHOD_NAMES.has(methodName)) problems.push(`${where}: unknown x-sdk-method "${methodName}"`);
    const full = `${resource}.${methodName}`;
    const previous = names.get(full);
    if (previous) problems.push(`${where}: appfolio.${full}() collides with ${previous}`);
    names.set(full, where);
    resources.add(resource);

    const filters = filterNames(op);
    const groups = op['x-sdk-required-filters'];
    if (groups !== undefined) {
      if (!Array.isArray(groups) || groups.length === 0 || groups.some((g) => !Array.isArray(g) || g.length === 0)) {
        problems.push(`${where}: x-sdk-required-filters must be a non-empty list of non-empty lists`);
      } else {
        for (const name of groups.flat() as string[]) {
          if (!filters.includes(name)) problems.push(`${where}: required filter "${name}" is not a filter here`);
        }
      }
    }
    const retrievable = op['x-sdk-retrievable-by'] as Obj | undefined;
    if (retrievable) {
      const by = String(retrievable.filter);
      const extras = Object.keys((retrievable.extraFilters as Obj | undefined) ?? {});
      for (const name of [by, ...extras]) {
        if (!filters.includes(name)) problems.push(`${where}: x-sdk-retrievable-by uses unknown filter "${name}"`);
      }
      if (Array.isArray(groups)) {
        const provided = new Set([by, ...extras]);
        const satisfied = (groups as string[][]).some((group) => group.every((name) => provided.has(name)));
        if (!satisfied) problems.push(`${where}: retrieve-by-${by} cannot satisfy the required filters`);
      }
    }
    if (op['x-sdk-async-job'] && !((successBody(doc, op)?.properties as Obj | undefined)?.JobId !== undefined)) {
      problems.push(`${where}: x-sdk-async-job set but the success body has no JobId`);
    }
  }

  // A sub-resource name must not shadow a method on its parent (appfolio.bills.attachments vs a method "attachments").
  for (const resource of resources) {
    const parent = resource.split('.').slice(0, -1).join('.');
    const child = resource.split('.').pop() as string;
    if (parent && names.has(`${parent}.${child}`))
      problems.push(`appfolio.${resource} shadows method ${parent}.${child}()`);
  }
  for (const { path, method, op } of ops) {
    const replacement = op['x-sdk-replacement'];
    if (typeof replacement === 'string' && !names.has(replacement)) {
      problems.push(`${method.toUpperCase()} ${path}: x-sdk-replacement "${replacement}" is not a method`);
    }
  }
  if (problems.length) throw new SpecValidationError(problems);
}

/** Snapshot + overlays → validated document. */
export function buildSpec(date: string = currentSnapshotDate()): OpenAPIDocument {
  const { document } = applyOverlays(loadSnapshot(date), loadOverlays());
  document.info['x-sdk-snapshot'] = date;
  validateSpec(document);
  return document;
}

export function writeBuiltSpec(doc: OpenAPIDocument): string {
  mkdirSync(dirname(BUILD_SPEC_PATH), { recursive: true });
  writeFileSync(BUILD_SPEC_PATH, stableStringify(doc));
  return BUILD_SPEC_PATH;
}

export function readBuiltSpec(): OpenAPIDocument {
  return JSON.parse(readFileSync(BUILD_SPEC_PATH, 'utf8')) as OpenAPIDocument;
}
