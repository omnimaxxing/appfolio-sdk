/**
 * JSON Schema (2020-12 subset) for every response type, used by the opt-in `strictResponses` mode and
 * exported for consumers. Response fields are never `required`: AppFolio omits fields the credential
 * isn't granted. Enums are kept, so a new AppFolio enum value shows up as drift in strict mode.
 */
import type { IR, TypeRef } from '../ir.ts';
import type { OperationTypes } from './types.ts';
import { RESPONSE_NULLS } from './types.ts';

export type JsonSchema = Record<string, unknown>;

function withNull(schema: JsonSchema, nullable: boolean): JsonSchema {
  if (!nullable) return schema;
  if (typeof schema.type === 'string') return { ...schema, type: [schema.type, 'null'] };
  return { anyOf: [schema, { type: 'null' }] };
}

export function toJsonSchema(ref: TypeRef): JsonSchema {
  switch (ref.kind) {
    case 'primitive': {
      if (ref.type === 'unknown') return {};
      const schema: JsonSchema = { type: ref.type };
      if (ref.format && ref.type === 'string' && !ref.wireFormat) schema.format = ref.format;
      if (ref.wireFormat) schema['x-sdk-wire-format'] = ref.wireFormat;
      return schema;
    }
    case 'enum':
      return { enum: ref.values };
    case 'array':
      return { type: 'array', items: toJsonSchema(ref.items) };
    case 'object': {
      const properties: Record<string, JsonSchema> = {};
      for (const field of ref.fields) {
        properties[field.wireName] = withNull(toJsonSchema(field.type), field.nullable || RESPONSE_NULLS === 'all');
      }
      return { type: 'object', properties };
    }
    case 'union':
      return { anyOf: ref.members.map(toJsonSchema) };
  }
}

/** type name → JSON Schema, for every operation's response type. */
export function emitSchemas(ir: IR, roles: Map<unknown, OperationTypes>): Map<string, JsonSchema> {
  const out = new Map<string, JsonSchema>();
  for (const op of ir.operations) {
    const name = roles.get(op)?.response;
    if (!name || out.has(name) || !op.response.type) continue;
    out.set(name, {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: name,
      ...toJsonSchema(op.response.type),
    });
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function renderSchemasModule(schemas: Map<string, JsonSchema>, header: string): string {
  const entries = [...schemas].map(([name, schema]) => `  ${name}: ${JSON.stringify(schema)},`).join('\n');
  return `${header}
/** JSON Schema for every response type, keyed by type name. Loaded lazily by \`strictResponses\`. */
export const schemas: Record<string, Record<string, unknown>> = {
${entries}
};
`;
}
