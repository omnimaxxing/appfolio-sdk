/**
 * Intermediate representation: the built spec, fully resolved. Emitters never see `$ref`, `allOf`
 * or OpenAPI quirks, only these types.
 */
import { type HttpMethod, listOperations, type OpenAPIDocument } from './load.ts';
import { paramName, typeBaseName } from './naming.ts';
import { isDeprecatedText, proseDefault } from './tsdoc.ts';

type Obj = Record<string, unknown>;

export type Primitive = 'string' | 'number' | 'integer' | 'boolean' | 'unknown' | 'null';

export type TypeRef =
  | { kind: 'primitive'; type: Primitive; format?: string | undefined; wireFormat?: string | undefined }
  | { kind: 'enum'; values: (string | number | boolean)[] }
  | { kind: 'array'; items: TypeRef }
  | { kind: 'object'; fields: Field[]; additional: boolean; title?: string | undefined }
  | { kind: 'union'; members: TypeRef[]; exclusiveKeys?: boolean };

export interface Field {
  wireName: string;
  type: TypeRef;
  required: boolean;
  nullable: boolean;
  /** Ours (x-sdk-description); spec/descriptions may override at emit time. */
  description: string;
  /** Evidence-backed note (x-sdk-note), appended after the description. */
  note: string;
  example: unknown;
  defaultValue: unknown;
  deprecated: boolean;
  sensitive: boolean;
  multi: boolean;
}

export interface Pagination {
  style: 'next_page_path';
  defaultSize: number | undefined;
  sizeSettable: boolean;
}

export interface PathParam {
  wireName: string;
  name: string;
  description: string;
}

export interface Operation {
  id: string;
  method: HttpMethod;
  path: string;
  resource: string;
  methodName: string;
  /** Base type name, e.g. `BillAttachment`. */
  typeBase: string;
  summary: string;
  description: string;
  tags: string[];
  deprecated: boolean;
  replacement: string | undefined;
  notes: string[];
  pathParams: PathParam[];
  filters: Field[];
  requiredFilterGroups: string[][];
  pagination: Pagination | 'none' | undefined;
  responseShape: string | undefined;
  requestBody: { contentType: string; type: TypeRef; required: boolean; example: unknown } | undefined;
  /** The useful payload: list item, retrieved record, or write response. Undefined for 204. */
  response: { status: number; type: TypeRef | undefined; isList: boolean };
  rateClass: 'standard' | 'gl_details' | 'jobs';
  concurrency: number | undefined;
  idempotent: boolean;
  asyncJob: boolean;
  retrievableBy: { filter: string; extraFilters: Record<string, unknown> } | undefined;
  unverified: boolean;
}

export interface IR {
  snapshot: string;
  operations: Operation[];
}

export class IRBuilder {
  readonly doc: OpenAPIDocument;
  constructor(doc: OpenAPIDocument) {
    this.doc = doc;
  }

  private deref(node: unknown, seen = 0): Obj {
    const obj = (node ?? {}) as Obj;
    if (typeof obj.$ref !== 'string' || seen > 20) return obj;
    const target = obj.$ref
      .replace(/^#\//, '')
      .split('/')
      .reduce<unknown>((acc, part) => (acc as Obj | undefined)?.[part], this.doc) as Obj | undefined;
    if (!target) throw new Error(`Unresolvable $ref ${obj.$ref}`);
    // Siblings of $ref (our x-sdk-* extensions, descriptions, examples) override the target.
    const { $ref: _ref, ...siblings } = obj;
    return { ...this.deref(target, seen + 1), ...siblings };
  }

  /** Resolves $ref and merges allOf into one schema object. */
  resolveSchema(node: unknown): Obj {
    const schema = this.deref(node);
    if (!Array.isArray(schema.allOf)) return schema;
    const { allOf, ...rest } = schema;
    const merged: Obj = {};
    const properties: Obj = {};
    const required = new Set<string>();
    for (const part of [...(allOf as unknown[]), rest]) {
      const resolved = this.resolveSchema(part);
      for (const [key, value] of Object.entries(resolved)) {
        if (key === 'properties') Object.assign(properties, value as Obj);
        else if (key === 'required') for (const name of value as string[]) required.add(name);
        else merged[key] = value;
      }
    }
    if (Object.keys(properties).length) merged.properties = properties;
    if (required.size) merged.required = [...required];
    return merged;
  }

  typeOf(node: unknown): { type: TypeRef; nullable: boolean } {
    const schema = this.resolveSchema(node);
    const nullable = schema.nullable === true;
    if (Array.isArray(schema.enum)) {
      return { type: { kind: 'enum', values: schema.enum as (string | number | boolean)[] }, nullable };
    }
    if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
      const parts = ((schema.oneOf ?? schema.anyOf) as unknown[]).map((part) => this.resolveSchema(part));
      const nonNull = parts.filter((part) => part.type !== 'null');
      const hasNull = nonNull.length !== parts.length;
      // oneOf of single-property objects beside base properties = "include exactly one of these keys".
      if (schema.properties && nonNull.every((p) => p.properties && Object.keys(p.properties as Obj).length === 1)) {
        const base = this.objectType({ ...schema, oneOf: undefined }) as Extract<TypeRef, { kind: 'object' }>;
        const members = nonNull.map((part) => {
          const obj = this.objectType(part) as Extract<TypeRef, { kind: 'object' }>;
          return { ...obj, fields: obj.fields.map((f) => ({ ...f, required: true })) } satisfies TypeRef;
        });
        return {
          type: { kind: 'union', members: [base, { kind: 'union', members, exclusiveKeys: true }] },
          nullable: nullable || hasNull,
        };
      }
      const members = nonNull.map((part) => this.typeOf(part).type);
      const single = members.length === 1 ? members[0] : undefined;
      return { type: single ?? { kind: 'union', members }, nullable: nullable || hasNull };
    }
    const type = schema.type;
    if (type === 'array') return { type: { kind: 'array', items: this.typeOf(schema.items).type }, nullable };
    if (type === 'object' || schema.properties) return { type: this.objectType(schema), nullable };
    if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') {
      const format = typeof schema.format === 'string' && schema.format !== type ? schema.format : undefined;
      const wireFormat = typeof schema['x-sdk-wire-format'] === 'string' ? schema['x-sdk-wire-format'] : undefined;
      return { type: { kind: 'primitive', type, format, wireFormat }, nullable };
    }
    if (type === 'null') return { type: { kind: 'primitive', type: 'null' }, nullable: true };
    return { type: { kind: 'primitive', type: 'unknown' }, nullable };
  }

  private objectType(schema: Obj): TypeRef {
    const required = new Set((schema.required as string[] | undefined) ?? []);
    const fields = Object.entries((schema.properties as Obj | undefined) ?? {}).map(([name, raw]) =>
      this.field(name, raw, required.has(name)),
    );
    const additional = schema.additionalProperties !== undefined && schema.additionalProperties !== false;
    return { kind: 'object', fields, additional, title: typeof schema.title === 'string' ? schema.title : undefined };
  }

  field(wireName: string, raw: unknown, required: boolean): Field {
    const schema = this.resolveSchema(raw);
    const { type, nullable } = this.typeOf(raw);
    // AppFolio's prose and examples never reach generated output (they're login-gated documentation). Facts
    // extracted from them stay: a default value, a deprecation flag. Our own text comes from x-sdk-description
    // (overlays, with evidence) and spec/descriptions (emit time); x-sdk-note is an evidence-backed note.
    const appfolioText = typeof schema.description === 'string' ? schema.description : '';
    const ours = typeof schema['x-sdk-description'] === 'string' ? schema['x-sdk-description'] : '';
    const note = typeof schema['x-sdk-note'] === 'string' ? schema['x-sdk-note'] : '';
    return {
      wireName,
      type,
      required,
      nullable,
      description: ours,
      note,
      example: undefined,
      defaultValue: schema.default ?? proseDefault(appfolioText),
      deprecated: schema.deprecated === true || isDeprecatedText(appfolioText),
      sensitive: schema['x-sdk-sensitive'] === true,
      multi: schema['x-sdk-multi'] === true,
    };
  }

  private content(node: unknown): { contentType: string; media: Obj } | undefined {
    const content = (this.deref(node).content as Record<string, Obj> | undefined) ?? {};
    const contentType = Object.keys(content)[0];
    return contentType ? { contentType, media: content[contentType] as Obj } : undefined;
  }

  operation(path: string, method: HttpMethod, op: Obj, pathItem: Obj): Operation {
    const resource = String(op['x-sdk-resource']);
    const methodName = String(op['x-sdk-method']);
    const params = [
      ...((pathItem.parameters as Obj[] | undefined) ?? []),
      ...((op.parameters as Obj[] | undefined) ?? []),
    ].map((p) => this.deref(p));
    const segments = path.split('/').filter(Boolean);
    const pathParams: PathParam[] = params
      .filter((p) => p.in === 'path')
      .sort((a, b) => path.indexOf(`{${String(a.name)}}`) - path.indexOf(`{${String(b.name)}}`))
      .map((p) => {
        const wireName = String(p.name);
        const owner = segments[segments.indexOf(`{${wireName}}`) - 1] ?? resource;
        return { wireName, name: paramName(wireName, owner), description: '' };
      });
    const filtersParam = params.find((p) => p.name === 'filters');
    const filterSchema = filtersParam ? this.resolveSchema(filtersParam.schema) : undefined;
    const filters = Object.entries((filterSchema?.properties as Obj | undefined) ?? {}).map(([name, raw]) =>
      this.field(name, raw, false),
    );

    const body = this.content(op.requestBody);
    const requestBody = body
      ? {
          contentType: body.contentType,
          type: this.typeOf(body.media.schema).type,
          required: this.deref(op.requestBody).required === true,
          example: undefined,
        }
      : undefined;

    const responses = (op.responses as Record<string, unknown>) ?? {};
    const statusKey = Object.keys(responses).find((code) => code.startsWith('2')) ?? '200';
    const success = this.content(responses[statusKey]);
    // 204 No Content never has a body, whatever the spec declares.
    const bodySchema =
      statusKey !== '204' && success?.contentType === 'application/json'
        ? this.resolveSchema(success.media.schema)
        : undefined;
    const isList = method === 'get' && op['x-sdk-pagination'] !== 'none';
    let responseType: TypeRef | undefined;
    if (bodySchema) {
      const props = (bodySchema.properties as Obj | undefined) ?? {};
      if (isList && bodySchema.type === 'array') responseType = this.typeOf(bodySchema.items).type;
      else if (isList && props.data) responseType = this.typeOf(this.resolveSchema(props.data).items).type;
      else if (op['x-sdk-response-shape'] === 'data' && props.data) responseType = this.typeOf(props.data).type;
      else responseType = this.typeOf(bodySchema).type;
    }

    const pagination = op['x-sdk-pagination'];
    const retrievable = op['x-sdk-retrievable-by'] as Obj | undefined;
    return {
      id: String(op.operationId),
      method,
      path,
      resource,
      methodName,
      typeBase: typeof op['x-sdk-type-base'] === 'string' ? op['x-sdk-type-base'] : typeBaseName(resource),
      // Ours, filled in by generate() from spec/descriptions (AppFolio's summary/description are never used).
      summary: '',
      description: '',
      tags: (op.tags as string[] | undefined) ?? [],
      deprecated: op.deprecated === true,
      replacement: typeof op['x-sdk-replacement'] === 'string' ? op['x-sdk-replacement'] : undefined,
      notes: (op['x-sdk-notes'] as string[] | undefined) ?? [],
      pathParams,
      filters,
      requiredFilterGroups: (op['x-sdk-required-filters'] as string[][] | undefined) ?? [],
      pagination:
        pagination === 'none'
          ? 'none'
          : pagination && typeof pagination === 'object'
            ? {
                style: 'next_page_path',
                defaultSize: (pagination as Obj).defaultSize as number | undefined,
                sizeSettable: (pagination as Obj).sizeSettable === true,
              }
            : undefined,
      responseShape: typeof op['x-sdk-response-shape'] === 'string' ? op['x-sdk-response-shape'] : undefined,
      requestBody,
      response: { status: Number(statusKey), type: responseType, isList },
      rateClass: (op['x-sdk-rate-class'] as Operation['rateClass'] | undefined) ?? 'standard',
      concurrency: typeof op['x-sdk-concurrency'] === 'number' ? op['x-sdk-concurrency'] : undefined,
      idempotent: op['x-sdk-idempotent'] === true,
      asyncJob: Boolean(op['x-sdk-async-job']),
      retrievableBy: retrievable
        ? {
            filter: String(retrievable.filter),
            extraFilters: (retrievable.extraFilters as Record<string, unknown>) ?? {},
          }
        : undefined,
      unverified: Boolean(bodySchema?.['x-sdk-unverified']),
    };
  }
}

export function buildIR(doc: OpenAPIDocument): IR {
  const builder = new IRBuilder(doc);
  const operations = listOperations(doc).map(({ path, method, op }) =>
    builder.operation(path, method, op, doc.paths[path] as Obj),
  );
  return { snapshot: String(doc.info['x-sdk-snapshot'] ?? ''), operations };
}
