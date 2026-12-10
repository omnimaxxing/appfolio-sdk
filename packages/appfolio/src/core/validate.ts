/**
 * A small JSON Schema validator for the subset our generator emits (type, enum, properties,
 * items, anyOf, format). Problems name the path and the expectation, never the value: values can be
 * sensitive.
 */
type Schema = Record<string, unknown>;

const FORMATS: Record<string, RegExp> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/,
};

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(expected: string, actual: string): boolean {
  return expected === actual || (expected === 'number' && actual === 'integer');
}

export function validateSchema(schema: Schema, value: unknown, path = '$', problems: string[] = []): string[] {
  if (problems.length >= 50) return problems;
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Schema[]).some((option) => validateSchema(option, value, path, []).length === 0);
    if (!ok) problems.push(`${path}: matches none of the allowed shapes (got ${typeName(value)})`);
    return problems;
  }
  if (Array.isArray(schema.enum)) {
    if (!(schema.enum as unknown[]).includes(value))
      problems.push(`${path}: value not in enum [${(schema.enum as unknown[]).join(', ')}]`);
    return problems;
  }
  const actual = typeName(value);
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!allowed.some((t) => typeMatches(t, actual))) {
      problems.push(`${path}: expected ${allowed.join(' | ')}, got ${actual}`);
      return problems;
    }
  }
  if (typeof value === 'string' && typeof schema.format === 'string') {
    const pattern = FORMATS[schema.format];
    if (pattern && !pattern.test(value)) problems.push(`${path}: not a valid ${schema.format}`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => {
      validateSchema(schema.items as Schema, item, `${path}[${i}]`, problems);
    });
  }
  if (actual === 'object' && schema.properties) {
    const props = schema.properties as Record<string, Schema>;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const sub = props[key];
      if (sub) validateSchema(sub, child, `${path}.${key}`, problems);
      else problems.push(`${path}.${key}: field not in the spec`);
    }
  }
  return problems;
}
