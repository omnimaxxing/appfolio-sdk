/** Deterministic synthetic records shaped by the generated JSON Schemas. No real data, ever. */

type Schema = Record<string, unknown>;

/** mulberry32: small, fast, deterministic. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function uuid(rand: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

export interface GenerateContext {
  rand: () => number;
  index: number;
  /** Returns an existing ID for a `<Type>Id` field (e.g. PropertyId → a mock property), if any. */
  linkedId: (fieldName: string) => string | undefined;
  /** Base time for timestamps. */
  now: number;
}

function sample(schema: Schema, name: string, ctx: GenerateContext, depth: number): unknown {
  if (Array.isArray(schema.anyOf)) {
    const options = (schema.anyOf as Schema[]).filter((o) => o.type !== 'null');
    return sample(options[0] ?? {}, name, ctx, depth);
  }
  if (Array.isArray(schema.enum)) {
    const values = schema.enum as unknown[];
    return values[Math.floor(ctx.rand() * values.length)];
  }
  const type = Array.isArray(schema.type)
    ? (schema.type as string[]).find((t) => t !== 'null')
    : (schema.type as string | undefined);
  switch (type) {
    case 'object': {
      if (depth > 4) return {};
      const out: Record<string, unknown> = {};
      for (const [field, child] of Object.entries((schema.properties as Record<string, Schema> | undefined) ?? {})) {
        out[field] = sample(child, field, ctx, depth + 1);
      }
      return out;
    }
    case 'array': {
      if (depth > 4) return [];
      const count = Math.floor(ctx.rand() * 3);
      return Array.from({ length: count }, () => sample((schema.items as Schema) ?? {}, name, ctx, depth + 1));
    }
    case 'integer':
      return Math.floor(ctx.rand() * 1000);
    case 'number':
      return Math.round(ctx.rand() * 100_000) / 100;
    case 'boolean':
      return ctx.rand() < 0.5;
    case 'string':
      return sampleString(schema, name, ctx);
    default:
      return null;
  }
}

function sampleString(schema: Schema, name: string, ctx: GenerateContext): string {
  const date = new Date(ctx.now - Math.floor(ctx.rand() * 365) * 86_400_000);
  const wire = schema['x-sdk-wire-format'];
  if (wire === 'MM/DD/YYYY') return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${date.getUTCFullYear()}`;
  if (wire === 'amount-with-separators')
    return (ctx.rand() * 5000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (schema.format === 'uuid' || /Id$/.test(name))
    return (/^(.+)Id$/.test(name) && ctx.linkedId(name)) || uuid(ctx.rand);
  if (schema.format === 'date-time') return `${date.toISOString().slice(0, 19)}Z`;
  if (schema.format === 'date') return date.toISOString().slice(0, 10);
  if (schema.format === 'decimal' || /Amount|Balance|Rent|Price|Total|Deposit/.test(name))
    return (ctx.rand() * 5000).toFixed(2);
  if (/Email/.test(name)) return `person${ctx.index}@example.com`;
  if (/Phone/.test(name)) return `555-01${pad(ctx.index % 100)}`;
  if (/SocialSecurityNumber/.test(name)) return '000-00-0000';
  if (/(Birth|DateOfBirth)/.test(name)) return '1990-01-01';
  if (/Name$/.test(name)) return `Sample ${name.replace(/Name$/, '')} ${ctx.index + 1}`.trim();
  return `${name} ${ctx.index + 1}`;
}

/** One record for `schema`, with a fresh `Id` and a `LastUpdatedAt` within the last year. */
export function generateRecord(schema: Schema, ctx: GenerateContext): Record<string, unknown> {
  const record = sample(schema, '', ctx, 0) as Record<string, unknown>;
  const props = (schema.properties as Record<string, unknown> | undefined) ?? {};
  record.Id = uuid(ctx.rand);
  if ('LastUpdatedAt' in props) {
    record.LastUpdatedAt = `${new Date(ctx.now - Math.floor(ctx.rand() * 30 * 86_400_000)).toISOString().slice(0, 19)}Z`;
  }
  return record;
}
