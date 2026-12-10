/**
 * The JSONPath subset our overlays use (RFC 9535 syntax):
 *   $                      root
 *   .name  ['name']        child member (bracket form allows any characters, e.g. '/bills/{billId}')
 *   [0]                    array index
 *   .*  [*]                every child
 *   [?(@.a.b == 'v')]      filter children by equality (also [?@.a=='v'], numbers and booleans)
 * Recursive descent (`..`) is deliberately unsupported: overlay targets must be explicit.
 */

type Segment =
  | { kind: 'name'; name: string }
  | { kind: 'index'; index: number }
  | { kind: 'wildcard' }
  | { kind: 'filter'; path: string[]; value: string | number | boolean };

export interface PathMatch {
  /** Container holding the value; undefined only for the root. */
  parent: Record<string, unknown> | unknown[] | undefined;
  /** Key or index of the value inside `parent`. */
  key: string | number | undefined;
  value: unknown;
  /** Normalized path of the match, e.g. `$['paths']['/bills']['get']`. */
  path: string;
}

export class JsonPathSyntaxError extends Error {
  constructor(expression: string, detail: string) {
    super(`Invalid JSONPath "${expression}": ${detail}`);
    this.name = 'JsonPathSyntaxError';
  }
}

export function parseJsonPath(expression: string): Segment[] {
  const fail = (detail: string): never => {
    throw new JsonPathSyntaxError(expression, detail);
  };
  if (!expression.startsWith('$')) fail('must start with $');
  const segments: Segment[] = [];
  let i = 1;
  while (i < expression.length) {
    const ch = expression[i];
    if (ch === '.') {
      if (expression[i + 1] === '.') fail('recursive descent (..) is not supported');
      if (expression[i + 1] === '*') {
        segments.push({ kind: 'wildcard' });
        i += 2;
        continue;
      }
      const match = /^[A-Za-z_$][\w$-]*/.exec(expression.slice(i + 1));
      if (!match) fail(`expected a member name at position ${i + 1}`);
      segments.push({ kind: 'name', name: (match as RegExpExecArray)[0] });
      i += 1 + (match as RegExpExecArray)[0].length;
    } else if (ch === '[') {
      const rest = expression.slice(i + 1);
      if (rest.startsWith('*]')) {
        segments.push({ kind: 'wildcard' });
        i += 3;
      } else if (rest.startsWith("'") || rest.startsWith('"')) {
        const [name, length] = readQuoted(rest, () => fail(`unterminated string at position ${i + 1}`));
        if (rest[length] !== ']') fail(`expected ] at position ${i + 1 + length}`);
        segments.push({ kind: 'name', name });
        i += 1 + length + 1;
      } else if (rest.startsWith('?')) {
        const close = findFilterEnd(rest);
        if (close < 0) fail(`unterminated filter at position ${i}`);
        segments.push(parseFilter(rest.slice(1, close), fail));
        i += 1 + close + 1;
      } else {
        const match = /^(\d+)\]/.exec(rest);
        if (!match) fail(`unsupported selector at position ${i}`);
        segments.push({ kind: 'index', index: Number((match as RegExpExecArray)[1]) });
        i += 1 + (match as RegExpExecArray)[0].length;
      }
    } else {
      fail(`unexpected "${ch}" at position ${i}`);
    }
  }
  return segments;
}

function readQuoted(text: string, onError: () => never): [string, number] {
  const quote = text[0];
  let out = '';
  for (let j = 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') {
      out += text[j + 1] ?? '';
      j++;
    } else if (c === quote) {
      return [out, j + 1];
    } else {
      out += c;
    }
  }
  return onError();
}

function findFilterEnd(text: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let j = 0; j < text.length; j++) {
    const c = text[j];
    if (quote) {
      if (c === '\\') j++;
      else if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '(' || c === '[') {
      depth++;
    } else if (c === ')' || (c === ']' && depth > 0)) {
      depth--;
    } else if (c === ']' && depth === 0) {
      return j;
    }
  }
  return -1;
}

function parseFilter(body: string, fail: (detail: string) => never): Segment {
  let expr = body.trim();
  if (expr.startsWith('(') && expr.endsWith(')')) expr = expr.slice(1, -1).trim();
  const match = /^@((?:\.[A-Za-z_$][\w$-]*)+)\s*==\s*(.+)$/.exec(expr);
  if (!match) return fail(`only equality filters like [?(@.name=='filters')] are supported, got "${body}"`);
  const path = (match[1] as string).slice(1).split('.');
  const literal = (match[2] as string).trim();
  let value: string | number | boolean;
  if (literal.startsWith("'") || literal.startsWith('"')) {
    const [text, length] = readQuoted(literal, () => fail(`unterminated string in filter "${body}"`));
    if (length !== literal.length) fail(`unexpected text after string in filter "${body}"`);
    value = text;
  } else if (literal === 'true' || literal === 'false') {
    value = literal === 'true';
  } else if (/^-?\d+(\.\d+)?$/.test(literal)) {
    value = Number(literal);
  } else {
    return fail(`unsupported literal ${literal}`);
  }
  return { kind: 'filter', path, value };
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null;
}

function children(value: unknown): [string | number, unknown][] {
  if (Array.isArray(value)) return value.map((v, i) => [i, v]);
  if (isContainer(value)) return Object.entries(value);
  return [];
}

function formatKey(key: string | number): string {
  return typeof key === 'number' ? `[${key}]` : `['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
}

/** Evaluates `expression` against `root`. Returns every match, in document order. */
export function queryJsonPath(root: unknown, expression: string): PathMatch[] {
  let current: PathMatch[] = [{ parent: undefined, key: undefined, value: root, path: '$' }];
  for (const segment of parseJsonPath(expression)) {
    const next: PathMatch[] = [];
    for (const match of current) {
      const node = match.value;
      if (!isContainer(node)) continue;
      const push = (key: string | number, value: unknown) =>
        next.push({ parent: node, key, value, path: match.path + formatKey(key) });
      switch (segment.kind) {
        case 'name':
          if (!Array.isArray(node) && Object.hasOwn(node, segment.name)) push(segment.name, node[segment.name]);
          break;
        case 'index':
          if (Array.isArray(node) && segment.index < node.length) push(segment.index, node[segment.index]);
          break;
        case 'wildcard':
          for (const [key, value] of children(node)) push(key, value);
          break;
        case 'filter':
          for (const [key, value] of children(node)) {
            let probe: unknown = value;
            for (const part of segment.path)
              probe = isContainer(probe) ? (probe as Record<string, unknown>)[part] : undefined;
            if (probe === segment.value) push(key, value);
          }
          break;
      }
    }
    current = next;
  }
  return current;
}
