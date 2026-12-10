/**
 * Resource emitter: one file per top-level resource under src/generated/resources/, plus the public
 * `AppFolio` class (src/generated/client.ts) with every resource and the `AppFolio.*` type namespace.
 * Methods are thin: they hand an operations-table entry to the transport.
 */
import type { Field, IR, Operation, TypeRef } from '../ir.ts';
import { camel, pascal, singular, typeBaseName } from '../naming.ts';
import { docBlock } from '../tsdoc.ts';
import { describeGroups, type OperationTypes } from './types.ts';

const METHOD_ORDER = [
  'list',
  'retrieve',
  'create',
  'update',
  'put',
  'delete',
  'bulkCreate',
  'bulkCreateAsync',
  'bulkUpdate',
  'bulkPut',
  'bulkPutAsync',
];

/** `bills` → Bills, `bills.attachments` → BillAttachments, `communityAssociations.violations` → CommunityAssociationViolations. */
export function className(resource: string): string {
  const parts = resource.split('.');
  const last = parts.pop() as string;
  return `${parts.length ? typeBaseName(parts.join('.')) : ''}${pascal(last)}`;
}

// ---------------------------------------------------------------- examples

function filterExample(field: Field, multi: boolean): string {
  const { wireName, type } = field;
  if (wireName === 'LastUpdatedAtFrom') return 'AppFolio.EPOCH';
  if (type.kind === 'primitive' && type.format === 'date')
    return wireName.endsWith('To') ? "'2026-03-31'" : "'2026-01-01'";
  if (type.kind === 'primitive' && type.format === 'date-time')
    return wireName.endsWith('To') ? "'2026-01-02T00:00:00Z'" : "'2026-01-01T00:00:00Z'";
  if (/Ids?$/.test(wireName)) {
    const base = camel(wireName.replace(/s$/, ''));
    return multi ? `[${base}]` : base;
  }
  if (field.type.kind === 'enum' && typeof field.type.values[0] === 'string') return `'${field.type.values[0]}'`;
  return "'…'";
}

/** A small request body from the type alone: required fields (or the first few), placeholder values by type. */
function syntheticValue(ref: TypeRef, name: string, depth: number): string {
  switch (ref.kind) {
    case 'primitive':
      if (/Ids?$/.test(name) && ref.type === 'string') return camel(name);
      if (ref.type === 'boolean') return 'true';
      if (ref.type === 'integer' || ref.type === 'number') return '1';
      if (ref.format === 'date') return "'2026-01-01'";
      if (ref.format === 'date-time') return "'2026-01-01T00:00:00Z'";
      if (ref.format === 'decimal' || /Amount|Price|Rent|Total|Fee|Balance/.test(name)) return "'100.00'";
      return "'…'";
    case 'enum':
      return typeof ref.values[0] === 'string' ? `'${ref.values[0]}'` : String(ref.values[0]);
    case 'array':
      return depth > 1 ? '[]' : `[${syntheticValue(ref.items, name.replace(/s$/, ''), depth + 1)}]`;
    case 'object': {
      if (depth > 2) return '{ /* … */ }';
      const required = ref.fields.filter((f) => f.required);
      const shown = (required.length ? required : ref.fields.slice(0, 2)).slice(0, 6);
      return `{ ${shown.map((f) => `${f.wireName}: ${syntheticValue(f.type, f.wireName, depth + 1)}`).join(', ')} }`;
    }
    case 'union':
      return ref.members[0] ? syntheticValue(ref.members[0], name, depth) : "'…'";
    default:
      return "'…'";
  }
}

function exampleFor(op: Operation): string[] {
  const call = `appfolio.${op.resource}.${op.methodName}`;
  const args = op.pathParams.map((p) => p.name);
  switch (op.methodName) {
    case 'list': {
      const group = op.requiredFilterGroups[0] ?? [];
      const byName = new Map(op.filters.map((f) => [f.wireName, f]));
      const filters = group.map((name) => {
        const field = byName.get(name) as Field;
        return `${name}: ${filterExample(field, field.multi)}`;
      });
      const params = filters.length ? `{ filters: { ${filters.join(', ')} } }` : '';
      const item = camel(singular(op.resource.split('.').pop() as string));
      // Log a field the record really has (GlDetail, for one, has no Id).
      const fields = op.response.type?.kind === 'object' ? op.response.type.fields.map((f) => f.wireName) : [];
      const field = fields.includes('Id') ? 'Id' : (fields.find((f) => /Id$/.test(f)) ?? fields[0] ?? 'Id');
      return [`for await (const ${item} of ${call}(${params})) {`, `  console.log(${item}.${field});`, '}'];
    }
    case 'retrieve': {
      const item = camel(singular(op.resource.split('.').pop() as string));
      return [`const ${item} = await ${call}(${args[0] ?? `${item}Id`});`];
    }
    case 'delete':
      return [`await ${call}(${args.join(', ')});`];
    default: {
      let body = '{ /* … */ }';
      if (op.requestBody?.contentType === 'multipart/form-data') {
        body = "{ File: await toFile(bytes, 'document.pdf') }";
      } else if (op.requestBody?.type) {
        body = syntheticValue(op.requestBody.type, 'body', 0);
      }
      const callArgs = [...args, body].join(', ');
      if (op.asyncJob) {
        return [
          `const job = await ${call}(${callArgs});`,
          'await saveJobId(job.id); // results are deleted after 7 days',
          'const { succeeded, failed } = await job.wait();',
        ];
      }
      return [`const result = await ${call}(${callArgs});`];
    }
  }
}

// ---------------------------------------------------------------- method docs

function methodDoc(op: Operation, types: OperationTypes | undefined): string[] {
  const lines: string[] = [`${op.summary}.`.replace(/\.\.$/, '.'), ''];
  if (op.description && op.description !== op.summary) lines.push(op.description, '');
  if (op.requiredFilterGroups.length) {
    const sync = op.requiredFilterGroups.some((g) => g.includes('LastUpdatedAtFrom'))
      ? ' For a full sync use `{ LastUpdatedAtFrom: AppFolio.EPOCH }`.'
      : '';
    lines.push(`**Required filters:** ${describeGroups(op.requiredFilterGroups)}.${sync}`, '');
  }
  if (op.methodName === 'list') {
    const size = op.pagination !== 'none' && op.pagination?.defaultSize ? ` of up to ${op.pagination.defaultSize}` : '';
    lines.push(
      `**Pagination:** \`await\` for the first page, or \`for await\` over every item (pages${size} are fetched as you go). ID lists longer than 300 are split into several requests automatically.`,
      '',
    );
  }
  if (op.rateClass !== 'standard') {
    lines.push(
      `**Rate limit:** ${op.rateClass === 'gl_details' ? 'gl_details' : 'jobs'} allows at most 5 requests in any 15 seconds${op.concurrency === 1 ? ' and runs one request at a time' : ''}. The SDK paces this for you.`,
      '',
    );
  } else if (op.methodName === 'list') {
    lines.push(
      '**Rate limit:** 4,096 requests/hour per credential (about 1.1/second sustained) is the real constraint for large syncs.',
      '',
    );
  }
  if (op.asyncJob)
    lines.push('**Async:** returns a `Job`. Store `job.id`: AppFolio deletes job results after 7 days.', '');
  if (op.unverified)
    lines.push('**Note:** the response shape of this endpoint is inferred and not yet verified live.', '');
  for (const note of op.notes) lines.push(`- ${note}`);
  if (op.notes.length) lines.push('');

  for (const p of op.pathParams) lines.push(`@param ${p.name} - ${p.description || `The ${p.wireName}.`}`);
  if (op.methodName === 'list')
    lines.push(
      `@param params - Filters${op.pagination !== 'none' && op.pagination?.sizeSettable ? ' and page size' : ''}. See {@link ${types?.params}}.`,
    );
  else if (op.retrievableBy) lines.push(`@param ${idArgName(op)} - The record's ${op.retrievableBy.filter}.`);
  if (op.requestBody) lines.push(`@param body - See {@link ${types?.body}}.`);
  lines.push('@param options - Per-call options: `signal`, `timeout`, `maxRetries`, `idempotencyKey`, `headers`.');

  if (op.methodName === 'list') lines.push(`@returns A PagePromise of {@link ${types?.response}}.`);
  else if (op.asyncJob) lines.push('@returns A `Job` handle; `await job.wait()` for per-record results.');
  else if (types?.response) lines.push(`@returns {@link ${types.response}}.`);

  if (op.requiredFilterGroups.length)
    lines.push('@throws {MissingFilterError} before any request when required filters are missing.');
  if (op.pathParams.length || op.methodName === 'retrieve')
    lines.push('@throws {NotFoundError} when the record does not exist.');
  if (op.method !== 'get' && op.method !== 'delete')
    lines.push('@throws {UnprocessableEntityError} when AppFolio rejects the body (see `error.errors`).');
  lines.push("@throws {PermissionDeniedError} when the credential isn't entitled to this endpoint.");
  lines.push('@throws {RateLimitError} when a rate-limit wait would exceed `maxRetryAfter`.');
  lines.push('@example', '```ts', ...exampleFor(op), '```');
  if (op.deprecated) {
    lines.push(
      `@deprecated AppFolio deprecated this endpoint.${op.replacement ? ` Use \`appfolio.${op.replacement}()\` instead.` : ''}`,
    );
  }
  return lines;
}

function idArgName(op: Operation): string {
  return `${camel(singular(op.resource.split('.').pop() as string))}Id`;
}

// ---------------------------------------------------------------- methods

function renderMethod(op: Operation, types: OperationTypes | undefined): string[] {
  const out: string[] = [];
  const meta = /^[A-Za-z_$][\w$]*$/.test(op.id) ? `operations.${op.id}` : `operations[${JSON.stringify(op.id)}]`;
  const pathArgs = op.pathParams.map((p) => p.name);
  const pathSig = pathArgs.map((name) => `${name}: string`);
  const doc = docBlock(methodDoc(op, types), '  ');
  const argsArray = pathArgs.length ? `pathArgs: [${pathArgs.join(', ')}], ` : '';
  if (op.methodName === 'list') {
    const required = op.requiredFilterGroups.length > 0;
    const param = required ? `params: ${types?.params}` : `params: ${types?.params} = {}`;
    out.push(
      `${doc}  list(${[...pathSig, param].join(', ')}, options?: RequestOptions): PagePromise<${types?.response ?? 'unknown'}> {`,
      `    return this._list(${meta}, params, options${pathArgs.length ? `, [${pathArgs.join(', ')}]` : ''});`,
      '  }',
    );
    if (op.retrievableBy) {
      const id = idArgName(op);
      const retrieveOp: Operation = {
        ...op,
        methodName: 'retrieve',
        summary: `Retrieve one ${singular(op.resource.split('.').pop() as string)} by ${op.retrievableBy.filter}`,
        description: `Lists with \`filters[${op.retrievableBy.filter}]\` and returns the first match.${
          Object.keys(op.retrievableBy.extraFilters).length
            ? ` Also sends ${Object.entries(op.retrievableBy.extraFilters)
                .map(([k, v]) => `\`${k}=${String(v)}\``)
                .join(', ')} so hidden records are found too.`
            : ''
        }`,
        requiredFilterGroups: [],
        notes: [],
        pathParams: [],
      };
      out.push(
        '',
        `${docBlock(methodDoc(retrieveOp, types), '  ')}  retrieve(${id}: string, options?: RequestOptions): APIPromise<${types?.response ?? 'unknown'}> {`,
        `    return this._retrieveVia(${meta}, ${JSON.stringify(op.retrievableBy.filter)}, ${id}, ${JSON.stringify(op.retrievableBy.extraFilters)}, options);`,
        '  }',
      );
    }
    return out;
  }
  const sig = [...pathSig];
  if (op.requestBody) sig.push(`body: ${types?.body}`);
  sig.push('options?: RequestOptions');
  const input = `{ ${argsArray}${op.requestBody ? 'body ' : ''}}`.replace('{ }', '{}');
  const name = op.methodName;
  if (op.asyncJob) {
    out.push(
      `${doc}  ${name}(${sig.join(', ')}): APIPromise<Job> {`,
      `    return this._async(${meta}, ${input}, options);`,
      '  }',
    );
  } else {
    const response = types?.response ?? 'void';
    out.push(
      `${doc}  ${name}(${sig.join(', ')}): APIPromise<${response}> {`,
      `    return this._request<${response}>(${meta}, ${input}, options);`,
      '  }',
    );
  }
  return out;
}

interface ResourceNode {
  resource: string;
  ops: Operation[];
  children: string[];
}

export interface EmittedResources {
  files: Map<string, string>;
  classNames: string[];
}

export function emitResources(
  ir: IR,
  roles: Map<Operation, OperationTypes>,
  header: string,
  typeNames: string[],
): EmittedResources {
  const nodes = new Map<string, ResourceNode>();
  const ensure = (resource: string): ResourceNode => {
    let node = nodes.get(resource);
    if (!node) {
      node = { resource, ops: [], children: [] };
      nodes.set(resource, node);
      const parent = resource.split('.').slice(0, -1).join('.');
      if (parent) ensure(parent).children.push(resource);
    }
    return node;
  };
  for (const op of ir.operations) ensure(op.resource).ops.push(op);

  const files = new Map<string, string>();
  const classNames: string[] = [];
  const roots = [...nodes.keys()].filter((r) => !r.includes('.')).sort();
  for (const root of roots) {
    const inFile = [...nodes.keys()]
      .filter((r) => r === root || r.startsWith(`${root}.`))
      .sort((a, b) => b.split('.').length - a.split('.').length || (a < b ? -1 : 1));
    const usedTypes = new Set<string>();
    let usesJob = false;
    let usesPage = false;
    let usesApi = false;
    const classes: string[] = [];
    for (const resource of inFile) {
      const node = nodes.get(resource) as ResourceNode;
      const name = className(resource);
      if (typeNames.includes(name)) throw new Error(`Resource class ${name} collides with a generated type name`);
      classNames.push(name);
      const base = resource === 'jobs' ? 'JobsResourceBase' : 'APIResource';
      const body: string[] = [];
      for (const child of node.children.sort()) {
        const prop = child.split('.').pop() as string;
        body.push(
          `  /** \`appfolio.${child}\` */`,
          `  readonly ${prop}: ${className(child)} = new ${className(child)}(this._client);`,
        );
      }
      const ops = [...node.ops].sort((a, b) => METHOD_ORDER.indexOf(a.methodName) - METHOD_ORDER.indexOf(b.methodName));
      for (const op of ops) {
        const types = roles.get(op);
        for (const t of [types?.params, types?.body, types?.response]) if (t) usedTypes.add(t);
        if (op.asyncJob) usesJob = true;
        if (op.methodName === 'list') usesPage = true;
        if (op.methodName !== 'list' || op.retrievableBy) usesApi = true;
        if (body.length) body.push('');
        body.push(...renderMethod(op, types));
      }
      const tag = node.ops[0]?.tags[0];
      classes.push(
        `${docBlock([`\`appfolio.${resource}\`${tag ? `: ${tag}` : ''}.`], '')}export class ${name} extends ${base} {\n${body.join('\n')}\n}\n`,
      );
    }
    const coreImports = [usesApi ? 'APIPromise' : '', usesPage ? 'PagePromise' : ''].filter(Boolean);
    const imports = [
      coreImports.length ? `import type { ${coreImports.join(', ')} } from '../../core/api-promise.ts';` : '',
      usesJob ? "import type { Job } from '../../core/jobs.ts';" : '',
      `import { ${root === 'jobs' ? 'JobsResourceBase' : 'APIResource'} } from '../../core/resource.ts';`,
      "import type { RequestOptions } from '../../core/transport.ts';",
      "import { operations } from '../operations.ts';",
      usedTypes.size ? `import type { ${[...usedTypes].sort().join(', ')} } from '../types/index.ts';` : '',
    ].filter(Boolean);
    files.set(`resources/${root}.ts`, `${header}\n${imports.join('\n')}\n\n${classes.reverse().join('\n')}`);
  }

  // The public client.
  const props = roots.map((root) => {
    const tag = nodes.get(root)?.ops[0]?.tags[0] ?? root;
    return `  /** ${tag}: \`appfolio.${root}\` */\n  readonly ${root}: ${className(root)} = new ${className(root)}(this);`;
  });
  const imports = roots.map((root) => `import { ${className(root)} } from './resources/${root}.ts';`);
  const aliases = typeNames.map((t) => `  export import ${t} = Types.${t};`);
  files.set(
    'client.ts',
    `${header}
import { AppFolioCore } from '../client.ts';
${imports.join('\n')}
import * as Types from './types/index.ts';

/**
 * The AppFolio Database API client. Set it up once, on the server:
 *
 * \`\`\`ts
 * import { AppFolio } from 'appfolio-sdk';
 * export const appfolio = new AppFolio(); // reads APPFOLIO_CLIENT_ID, _SECRET, _DEVELOPER_ID, _DATABASE_ID
 * \`\`\`
 *
 * Then \`appfolio.<resource>.<method>()\`. Lists auto-page (\`for await\`), every write carries an
 * Idempotency-Key, and requests are rate limited and retried for you. Clients built from the same
 * credential share one OAuth token and one rate limiter.
 */
export class AppFolio extends AppFolioCore {
${props.join('\n')}
}

/** Every generated type, also available as \`AppFolio.<Type>\`. */
export declare namespace AppFolio {
${aliases.join('\n')}
}
`,
  );
  return { files, classNames };
}
