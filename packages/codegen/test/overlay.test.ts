import { describe, expect, test } from 'vitest';
import { JsonPathSyntaxError, parseJsonPath, queryJsonPath } from '../src/jsonpath.ts';
import { applyOverlays, type LoadedOverlay, OverlayError } from '../src/overlay.ts';

const doc = () => ({
  paths: {
    '/bills': {
      get: {
        parameters: [
          { name: 'page', schema: { type: 'object' } },
          {
            name: 'filters',
            schema: { properties: { Id: { type: 'string' }, LastUpdatedAtFrom: { type: 'string' } } },
          },
        ],
      },
      post: { tags: ['Bills'] },
    },
    '/bills/{billId}': { patch: { tags: ['Bills'] } },
  },
  list: [1, 2, 3],
});

const overlay = (actions: unknown[], version = '1.0.0'): LoadedOverlay => ({
  file: 'test.overlay.yaml',
  document: { overlay: version, info: { title: 't', version: '1' }, actions } as LoadedOverlay['document'],
});

describe('jsonpath', () => {
  test('bracket names allow any characters', () => {
    const [match] = queryJsonPath(doc(), "$.paths['/bills/{billId}'].patch");
    expect(match?.value).toEqual({ tags: ['Bills'] });
    expect(match?.path).toBe("$['paths']['/bills/{billId}']['patch']");
  });

  test('wildcards and equality filters', () => {
    expect(queryJsonPath(doc(), '$.paths[*].post')).toHaveLength(1);
    expect(queryJsonPath(doc(), '$.paths.*')).toHaveLength(2);
    const [filters] = queryJsonPath(doc(), "$.paths['/bills'].get.parameters[?(@.name=='filters')].schema.properties");
    expect(Object.keys(filters?.value as object)).toEqual(['Id', 'LastUpdatedAtFrom']);
    expect(queryJsonPath(doc(), "$.paths['/bills'].get.parameters[?@.name=='filters']")).toHaveLength(1);
  });

  test('indexes', () => {
    expect(queryJsonPath(doc(), '$.list[2]')[0]?.value).toBe(3);
    expect(queryJsonPath(doc(), '$.list[9]')).toHaveLength(0);
  });

  test('rejects unsupported syntax', () => {
    expect(() => parseJsonPath('$..name')).toThrow(JsonPathSyntaxError);
    expect(() => parseJsonPath('paths')).toThrow(/must start with \$/);
    expect(() => parseJsonPath('$.a[?(@.x > 1)]')).toThrow(/equality/);
  });
});

describe('applyOverlays', () => {
  test('update deep-merges objects and leaves the input untouched', () => {
    const input = doc();
    const { document } = applyOverlays(input, [
      overlay([{ target: "$.paths['/bills'].post", update: { 'x-sdk-method': 'create', tags: ['Replaced'] } }]),
    ]);
    expect(document.paths['/bills'].post).toEqual({ tags: ['Replaced'], 'x-sdk-method': 'create' });
    expect(input.paths['/bills'].post).toEqual({ tags: ['Bills'] });
  });

  test('update appends to an array target', () => {
    const { document } = applyOverlays(doc(), [overlay([{ target: '$.list', update: [4, 5] }])]);
    expect(document.list).toEqual([1, 2, 3, 4, 5]);
  });

  test('update replaces a primitive target', () => {
    const { document } = applyOverlays(doc(), [overlay([{ target: '$.list[0]', update: 9 }])]);
    expect(document.list).toEqual([9, 2, 3]);
  });

  test('remove deletes object members and array elements', () => {
    const { document } = applyOverlays(doc(), [
      overlay([
        { target: "$.paths['/bills'].post", remove: true },
        { target: '$.list[*]', remove: true },
      ]),
    ]);
    expect(document.paths['/bills']).not.toHaveProperty('post');
    expect(document.list).toEqual([]);
  });

  test('copy (1.1) merges a single source node into the target', () => {
    const { document } = applyOverlays(doc(), [
      overlay([{ target: "$.paths['/bills/{billId}'].patch", copy: "$.paths['/bills'].get.parameters[0]" }], '1.1.0'),
    ]);
    expect(document.paths['/bills/{billId}'].patch).toMatchObject({ name: 'page', tags: ['Bills'] });
  });

  test('copy needs overlay 1.1', () => {
    expect(() => applyOverlays(doc(), [overlay([{ target: '$.list', copy: '$.list[0]' }])])).toThrow(/1\.1\.0/);
  });

  test('a target that matches nothing throws by default', () => {
    expect(() => applyOverlays(doc(), [overlay([{ target: "$.paths['/gone'].get", update: { a: 1 } }])])).toThrow(
      OverlayError,
    );
    expect(() => applyOverlays(doc(), [overlay([{ target: "$.paths['/gone'].get", update: { a: 1 } }])])).toThrow(
      /did the spec change/,
    );
  });

  test("'collect' mode records missing targets and keeps going", () => {
    const { document, missing } = applyOverlays(
      doc(),
      [
        overlay([
          { target: "$.paths['/gone'].get", description: 'old endpoint', update: { a: 1 } },
          { target: "$.paths['/bills'].post", update: { b: 2 } },
        ]),
      ],
      { onMissingTarget: 'collect' },
    );
    expect(missing).toEqual([
      { file: 'test.overlay.yaml', actionIndex: 0, target: "$.paths['/gone'].get", description: 'old endpoint' },
    ]);
    expect(document.paths['/bills'].post).toMatchObject({ b: 2 });
  });

  test('each action needs exactly one verb', () => {
    expect(() => applyOverlays(doc(), [overlay([{ target: '$.list' }])])).toThrow(/exactly one/);
    expect(() => applyOverlays(doc(), [overlay([{ target: '$.list', update: 1, remove: true }])])).toThrow(
      /exactly one/,
    );
  });
});
