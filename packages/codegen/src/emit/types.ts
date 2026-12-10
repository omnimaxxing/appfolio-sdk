/**
 * TypeScript type emitter. One file per top-level resource under src/generated/types/.
 * The same IR type is rendered differently by mode:
 *   output  (responses): every field optional, open string enums, mutable arrays
 *   input   (request bodies): `required` honoured, `?: T | undefined`, closed enums, Date accepted
 *   filter  (list filters): like input, all optional (required groups are a separate union),
 *           multi-value filters also accept an array
 */
import type { Descriptions } from '../descriptions.ts';
import type { Field, IR, Operation, TypeRef } from '../ir.ts';
import { pascal, RESERVED_TYPE_NAMES, singular } from '../naming.ts';
import { docBlock } from '../tsdoc.ts';

export type Mode = 'input' | 'output' | 'filter';

/**
 * Response nullability policy. 'declared': `| null` only where the spec says nullable (the default).
 * 'all': every response field may be null. Set to 'all' after live observations (2026-12-09): AppFolio returned
 * null for 146 fields across 13 of the 19 endpoints that returned data, none declared nullable
 * (live observations, 2026-12-09).
 */
export const RESPONSE_NULLS: 'declared' | 'all' = 'all';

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

interface Decl {
  name: string;
  doc: string[];
  kind: 'interface' | 'alias';
  /** Interface: rendered member lines. Alias: the type expression. */
  body: string;
  children: Decl[];
}

export interface EmittedTypes {
  /** file name (e.g. `bills.ts`) → contents */
  files: Map<string, string>;
  /** Exported top-level type names, in emission order. */
  names: string[];
  /** Per operation: the names of its role types. */
  roles: Map<Operation, OperationTypes>;
}

export interface OperationTypes {
  params?: string;
  filters?: string;
  body?: string;
  response?: string;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const key = (name: string) => (IDENT.test(name) ? name : `'${name.replace(/'/g, "\\'")}'`);
const literal = (value: string | number | boolean) =>
  typeof value === 'string' ? `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : String(value);
const wrap = (expr: string) => (/[|&\s]/.test(expr) ? `(${expr})` : expr);
const arrayOf = (expr: string, mode: Mode) =>
  /[|&\s]/.test(expr)
    ? `${mode === 'output' ? 'Array' : 'ReadonlyArray'}<${expr}>`
    : `${mode === 'output' ? '' : 'readonly '}${expr}[]`;

export function formatNote(ref: TypeRef, mode: Mode): string | undefined {
  if (ref.kind !== 'primitive') return undefined;
  if (ref.wireFormat === 'MM/DD/YYYY') return 'Returned as `MM/DD/YYYY` (not ISO). Convert with `parseAppFolioDate()`.';
  if (ref.wireFormat === 'amount-with-separators') {
    return 'Amount string with thousands separators, e.g. `"1,234.56"`. Convert with `parseAmountCents()`.';
  }
  switch (ref.format) {
    case 'uuid':
      return 'UUID.';
    case 'date-time':
      return mode === 'output'
        ? 'Date-time `YYYY-MM-DDTHH:mm:ssZ` (UTC).'
        : 'Date-time `YYYY-MM-DDTHH:mm:ssZ` (UTC). A `Date` is converted for you (UTC, whole seconds).';
    case 'date':
      return mode === 'output'
        ? 'Date `YYYY-MM-DD`.'
        : 'Date `YYYY-MM-DD`. A `Date` is converted using its UTC date; pass a string when the local date matters.';
    case 'decimal':
      // Only when the value really is a string: some numeric fields carry the decimal format too.
      return ref.type === 'string'
        ? 'Decimal amount as a string (keeps precision). Convert with `parseAmountCents()` for arithmetic.'
        : undefined;
    default:
      return undefined;
  }
}

function exampleText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string') return `'${value}'`;
  const json = JSON.stringify(value);
  return json.length > 200 ? undefined : json;
}

export function fieldDoc(field: Field, mode: Mode, description: string | undefined = field.description): string[] {
  const lines: string[] = [];
  if (description) lines.push(description);
  if (field.note) lines.push(...(lines.length ? [''] : []), field.note);
  const note = formatNote(field.type, mode);
  const extra: string[] = [];
  if (note) extra.push(note);
  if (field.multi && mode === 'filter') extra.push('Accepts several values: pass an array (sent comma-separated).');
  if (field.sensitive && mode === 'output') {
    extra.push("Sensitive: removed from responses unless the client is created with `sensitiveFields: 'include'`.");
  }
  if (extra.length) lines.push(...(lines.length ? [''] : []), ...extra);
  const defaultValue = exampleText(field.defaultValue);
  if (defaultValue) lines.push(`@defaultValue ${defaultValue}`);
  const example =
    mode === 'filter' && field.multi && typeof field.example === 'string' && field.example.includes(',')
      ? `[${field.example
          .split(',')
          .map((v) => `'${v.trim()}'`)
          .join(', ')}]`
      : exampleText(field.example);
  if (example) lines.push(`@example ${example}`);
  if (field.deprecated) lines.push(`@deprecated ${description ? 'See the description above.' : ''}`.trim());
  return lines;
}

class Renderer {
  /** The resource whose types are being emitted (for resource-level description defaults). */
  resource = '';
  private readonly descriptions: Descriptions | undefined;
  constructor(descriptions?: Descriptions) {
    this.descriptions = descriptions;
  }

  /** Nested declarations get unique names within their owner's namespace. */
  private childName(owner: Decl, wanted: string): string {
    let name = wanted || 'Item';
    let n = 2;
    while (owner.children.some((c) => c.name === name)) name = `${wanted}${n++}`;
    return name;
  }

  render(ref: TypeRef, mode: Mode, owner: Decl, path: string, hint: string): string {
    switch (ref.kind) {
      case 'primitive': {
        if (ref.type === 'integer' || ref.type === 'number') return 'number';
        if (ref.type === 'string') {
          if (mode !== 'output' && ref.format === 'binary') return 'Uploadable';
          if (mode !== 'output' && (ref.format === 'date' || ref.format === 'date-time')) return 'string | Date';
          return 'string';
        }
        return ref.type;
      }
      case 'enum': {
        const values = ref.values.map(literal);
        if (mode === 'output' && ref.values.every((v) => typeof v === 'string')) values.push('(string & {})');
        return values.join(' | ');
      }
      case 'array': {
        const item = this.render(ref.items, mode, owner, path, singular(hint));
        return arrayOf(item, mode);
      }
      case 'object': {
        if (ref.fields.length === 0) return 'Record<string, unknown>';
        const name = this.childName(owner, pascal(hint));
        const child: Decl = { name, doc: [], kind: 'interface', body: '', children: [] };
        owner.children.push(child);
        child.body = this.members(ref.fields, mode, child, `${path}.${name}`);
        return `${path}.${name}`;
      }
      case 'union': {
        if (ref.exclusiveKeys) {
          const keys = ref.members.flatMap((m) => (m.kind === 'object' ? m.fields.map((f) => f.wireName) : []));
          return ref.members
            .map((member) => {
              if (member.kind !== 'object') return this.render(member, mode, owner, path, hint);
              const own = member.fields.map(
                (f) => `${key(f.wireName)}: ${this.render(f.type, mode, owner, path, f.wireName)}`,
              );
              const others = keys
                .filter((k) => !member.fields.some((f) => f.wireName === k))
                .map((k) => `${key(k)}?: never`);
              return `{ ${[...own, ...others].join('; ')} }`;
            })
            .map(wrap)
            .join(' | ');
        }
        const parts = ref.members.map((member, i) => {
          const memberHint = member.kind === 'object' ? (member.title ?? (i === 0 ? 'Fields' : `Option${i}`)) : hint;
          return this.render(member, mode, owner, path, memberHint);
        });
        const isIntersection =
          ref.members.length === 2 && ref.members[1]?.kind === 'union' && ref.members[1].exclusiveKeys;
        return isIntersection ? `${parts[0]} & (${parts[1]})` : parts.map(wrap).join(' | ');
      }
    }
  }

  field(field: Field, mode: Mode, owner: Decl, path: string): string {
    let type = this.render(field.type, mode, owner, path, field.wireName);
    if (mode === 'filter' && field.multi) type = `${wrap(type)} | ${arrayOf(type, 'filter')}`;
    const nullable = field.nullable || (mode === 'output' && RESPONSE_NULLS === 'all');
    if (nullable) type = `${type} | null`;
    const optional = mode === 'output' || mode === 'filter' || !field.required;
    if (optional && mode !== 'output') type = `${type} | undefined`;
    const description = this.descriptions
      ? this.descriptions.field(this.resource, path, field.wireName, field.description || undefined)
      : field.description;
    return `${docBlock(fieldDoc(field, mode, description), '  ')}  ${key(field.wireName)}${optional ? '?' : ''}: ${type};\n`;
  }

  members(fields: Field[], mode: Mode, owner: Decl, path: string): string {
    return fields.map((f) => this.field(f, mode, owner, path)).join('');
  }

  /** A top-level declaration for `ref` under `name`. */
  declare(name: string, ref: TypeRef, mode: Mode, doc: string[]): Decl {
    const decl: Decl = { name, doc, kind: 'interface', body: '', children: [] };
    if (ref.kind === 'object' && ref.fields.length > 0) {
      decl.body = this.members(ref.fields, mode, decl, name);
    } else {
      decl.kind = 'alias';
      decl.body = this.render(ref, mode, decl, name, 'Item');
    }
    return decl;
  }
}

function renderDecl(decl: Decl, indent: string, ambient: boolean): string {
  const exp = 'export ';
  let out = docBlock(decl.doc, indent);
  if (decl.kind === 'interface') {
    const body = decl.body
      .split('\n')
      .map((line) => (line ? indent + line : line))
      .join('\n');
    out += `${indent}${exp}interface ${decl.name} {\n${body}${indent}}\n`;
  } else {
    out += `${indent}${exp}type ${decl.name} = ${decl.body};\n`;
  }
  if (decl.children.length) {
    out += `\n${indent}${exp}${ambient ? '' : 'declare '}namespace ${decl.name} {\n`;
    out += decl.children.map((child) => renderDecl(child, `${indent}  `, true)).join('\n');
    out += `${indent}}\n`;
  }
  return out;
}

export function describeGroups(groups: string[][]): string {
  return groups.map((group) => group.map((name) => `\`${name}\``).join(' + ')).join(', or ');
}

const call = (op: Operation) => `\`appfolio.${op.resource}.${op.methodName}()\``;

function emitResource(ops: Operation[], renderer: Renderer, roles: Map<Operation, OperationTypes>): Decl[] {
  const decls: Decl[] = [];
  const base = (ops[0] as Operation).typeBase;
  const list = ops.find((op) => op.methodName === 'list');
  const retrieve = ops.find((op) => op.methodName === 'retrieve');
  const recordSource = list ?? retrieve;
  if (recordSource?.response.type) {
    decls.push(
      renderer.declare(base, recordSource.response.type, 'output', [
        `One record from ${call(recordSource)} (${recordSource.summary}).`,
        '',
        'Every field is optional and may be null: AppFolio omits fields your credential is not granted, and returns null for many others.',
      ]),
    );
  }
  if (list) {
    const types: OperationTypes = { response: base };
    if (list.filters.length) {
      const groups = list.requiredFilterGroups;
      const fieldsName = groups.length ? `${base}ListFilterFields` : `${base}ListFilters`;
      const doc = [`Filters for ${call(list)}. Names are AppFolio's, unchanged (PascalCase).`];
      decls.push(
        renderer.declare(fieldsName, { kind: 'object', fields: list.filters, additional: false }, 'filter', doc),
      );
      if (groups.length) {
        const byName = new Map(list.filters.map((f) => [f.wireName, f]));
        const holder: Decl = { name: `${base}ListFilters`, doc: [], kind: 'alias', body: '', children: [] };
        const variants = groups.map((group) => {
          const members = group.map((name) => {
            const field = byName.get(name) as Field;
            let type = renderer.render(field.type, 'filter', holder, holder.name, name);
            if (field.multi) type = `${wrap(type)} | ${arrayOf(type, 'filter')}`;
            return `${key(name)}: ${type}`;
          });
          return `{ ${members.join('; ')} }`;
        });
        holder.body = `${fieldsName} & (${variants.join(' | ')})`;
        holder.doc = [
          `Filters for ${call(list)}.`,
          '',
          `**Required:** ${describeGroups(groups)}.`,
          ...(groups.some((g) => g.includes('LastUpdatedAtFrom'))
            ? ['For a full sync use `{ LastUpdatedAtFrom: AppFolio.EPOCH }`.']
            : []),
        ];
        decls.push(holder);
      }
      types.filters = `${base}ListFilters`;
    }
    const required = list.requiredFilterGroups.length > 0;
    const sizeSettable = list.pagination !== 'none' && list.pagination?.sizeSettable === true;
    const paramLines: string[] = [];
    if (list.filters.length) {
      const requirement = required ? ` Required: ${describeGroups(list.requiredFilterGroups)}.` : '';
      const doc = docBlock([`Filters, sent as \`filters[Name]=value\`.${requirement}`], '  ');
      paramLines.push(`${doc}  filters${required ? '' : '?'}: ${base}ListFilters${required ? '' : ' | undefined'};\n`);
    }
    if (sizeSettable) {
      paramLines.push(
        `${docBlock(
          [
            `Page size. Defaults to ${list.pagination !== 'none' ? (list.pagination?.defaultSize ?? 'the endpoint default') : ''}; larger values are silently capped by AppFolio. Leave unset unless you need smaller pages.`,
          ],
          '  ',
        )}  page?: { size?: number | undefined } | undefined;\n`,
      );
    }
    decls.push({
      name: `${base}ListParams`,
      doc: [`Parameters for ${call(list)}.`],
      kind: 'interface',
      body: paramLines.join(''),
      children: [],
    });
    types.params = `${base}ListParams`;
    roles.set(list, types);
  }
  if (retrieve) roles.set(retrieve, { response: base });

  for (const op of ops) {
    if (op.methodName === 'list' || op.methodName === 'retrieve') continue;
    const suffix = pascal(op.methodName);
    const types: OperationTypes = {};
    if (op.requestBody) {
      const name = `${base}${suffix}Params`;
      decls.push(
        renderer.declare(name, op.requestBody.type, 'input', [`Request body for ${call(op)} (${op.summary}).`]),
      );
      types.body = name;
    }
    if (op.response.type && !op.asyncJob) {
      const name = `${base}${suffix}Response`;
      decls.push(renderer.declare(name, op.response.type, 'output', [`Response from ${call(op)}.`]));
      types.response = name;
    }
    roles.set(op, types);
  }
  return decls;
}

export function emitTypes(ir: IR, header: string, descriptions?: Descriptions): EmittedTypes {
  const renderer = new Renderer(descriptions);
  const byRoot = new Map<string, Operation[]>();
  for (const op of ir.operations) {
    const root = op.resource.split('.')[0] as string;
    byRoot.set(root, [...(byRoot.get(root) ?? []), op]);
  }
  const files = new Map<string, string>();
  const names: string[] = [];
  const roles = new Map<Operation, OperationTypes>();
  for (const root of [...byRoot.keys()].sort()) {
    const ops = byRoot.get(root) as Operation[];
    const resources = [...new Set(ops.map((op) => op.resource))].sort();
    const decls: Decl[] = [];
    for (const resource of resources) {
      const resourceOps = ops
        .filter((op) => op.resource === resource)
        .sort((a, b) => METHOD_ORDER.indexOf(a.methodName) - METHOD_ORDER.indexOf(b.methodName));
      renderer.resource = resource;
      decls.push(...emitResource(resourceOps, renderer, roles));
    }
    for (const decl of decls) {
      if (RESERVED_TYPE_NAMES.has(decl.name))
        throw new Error(`Generated type ${decl.name} collides with a runtime export`);
      if (names.includes(decl.name)) throw new Error(`Generated type name ${decl.name} is not unique`);
      names.push(decl.name);
    }
    const body = decls.map((decl) => renderDecl(decl, '', false)).join('\n');
    const imports = /\bUploadable\b/.test(body) ? "import type { Uploadable } from '../../core/uploads.ts';\n\n" : '';
    files.set(`${root}.ts`, `${header}\n${imports}${body}`);
  }
  const index = [...files.keys()].map((file) => `export type * from './${file}';`).join('\n');
  files.set('index.ts', `${header}\n${index}\n`);
  return { files, names, roles };
}
