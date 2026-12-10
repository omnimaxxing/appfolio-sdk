import { describe, expect, test } from 'vitest';
import { className } from '../src/emit/resources.ts';
import { generate } from '../src/generate.ts';
import { IRBuilder } from '../src/ir.ts';
import { hasPrivateSpec, type OpenAPIDocument } from '../src/load.ts';
import { singular, typeBaseName } from '../src/naming.ts';
import { buildSpec } from '../src/spec.ts';
import { cleanDescription, docBlock } from '../src/tsdoc.ts';

// AppFolio's spec is private (appfolio-sdk-private): spec-backed tests skip in a public clone.
const hasSpec = hasPrivateSpec();
const output = (hasSpec ? generate(buildSpec('2026-12-09')) : undefined) as ReturnType<typeof generate>;
const op = (resource: string, method: string) => {
  const found = output.ir.operations.find((o) => o.resource === resource && o.methodName === method);
  if (!found) throw new Error(`no ${resource}.${method}`);
  return found;
};

describe.skipIf(!hasSpec)('IR', () => {
  test('covers all 169 operations', () => {
    expect(output.ir.operations).toHaveLength(169);
    expect(output.ir.snapshot).toBe('2026-12-09');
  });

  test('list operations expose their item type, filters and pagination', () => {
    const bills = op('bills', 'list');
    expect(bills.response.isList).toBe(true);
    expect(bills.response.type?.kind).toBe('object');
    expect(bills.filters.map((f) => f.wireName)).toContain('LastUpdatedAtFrom');
    expect(bills.requiredFilterGroups).toEqual([['Id'], ['LastUpdatedAtFrom']]);
    expect(bills.pagination).toEqual({ style: 'next_page_path', defaultSize: 1000, sizeSettable: true });
  });

  test('path params are ordered and named for their owner segment', () => {
    expect(op('workOrders.attachments', 'delete').pathParams.map((p) => p.name)).toEqual([
      'workOrderId',
      'attachmentId',
    ]);
    expect(op('vendors.notes', 'update').pathParams.map((p) => p.name)).toEqual(['vendorId', 'noteId']);
    expect(op('inventories', 'update').pathParams.map((p) => p.name)).toEqual(['inventoryId']);
  });

  test('owners.retrieve unwraps { data }', () => {
    const retrieve = op('owners', 'retrieve');
    expect(retrieve.response.isList).toBe(false);
    expect(retrieve.response.type?.kind).toBe('object');
  });

  test('async jobs and retrieve helpers come through', () => {
    expect(op('vendors', 'bulkCreate').asyncJob).toBe(true);
    expect(op('bankAccounts', 'bulkCreate').asyncJob).toBe(false);
    expect(op('ownerGroups', 'list').retrievableBy).toEqual({
      filter: 'Id',
      extraFilters: { LastUpdatedAtFrom: '1970-01-01T00:00:00Z' },
    });
    expect(op('jobs', 'list').typeBase).toBe('JobRecord');
  });

  test('$ref siblings override the target, allOf merges, oneOf with null becomes nullable', () => {
    const doc = {
      openapi: '3.0.0',
      info: {},
      paths: {},
      components: {
        schemas: {
          Base: { type: 'object', required: ['A'], properties: { A: { type: 'string' } } },
          Status: { type: 'string', enum: ['x', 'y'] },
        },
      },
    } as unknown as OpenAPIDocument;
    const b = new IRBuilder(doc);
    expect(b.typeOf({ $ref: '#/components/schemas/Status', nullable: true })).toEqual({
      type: { kind: 'enum', values: ['x', 'y'] },
      nullable: true,
    });
    const merged = b.typeOf({
      allOf: [{ $ref: '#/components/schemas/Base' }, { properties: { B: { type: 'integer' } } }],
    });
    expect(merged.type.kind === 'object' && merged.type.fields.map((f) => [f.wireName, f.required])).toEqual([
      ['A', true],
      ['B', false],
    ]);
    expect(b.typeOf({ oneOf: [{ type: 'null' }, { type: 'string' }] })).toEqual({
      type: { kind: 'primitive', type: 'string', format: undefined, wireFormat: undefined },
      nullable: true,
    });
  });
});

describe('naming and docs helpers', () => {
  test('singular and type base names', () => {
    expect(['properties', 'pricingMatrices', 'bills', 'glDetails', 'leases'].map(singular)).toEqual([
      'property',
      'pricingMatrix',
      'bill',
      'glDetail',
      'lease',
    ]);
    expect(typeBaseName('communityAssociations.violations.attachments')).toBe(
      'CommunityAssociationViolationAttachment',
    );
    expect(typeBaseName('units.pricingMatrices')).toBe('UnitPricingMatrix');
  });

  test('descriptions lose HTML and prose examples/defaults; comments stay well-formed', () => {
    expect(cleanDescription('Default: `Cash` <br> Example: `filters[X]=1` <br> Basis.<br>Second')).toBe(
      'Basis.\nSecond',
    );
    expect(docBlock(['a */ b'])).toBe('/** a *\\/ b */\n');
    expect(docBlock([])).toBe('');
  });
});

describe.skipIf(!hasSpec)('golden output', () => {
  for (const file of ['bills', 'glDetails', 'communityAssociations', 'workOrders', 'jobs']) {
    test(`types/${file}.ts`, async () => {
      await expect(output.files.get(`types/${file}.ts`)).toMatchFileSnapshot(`./__golden__/${file}.ts.golden`);
    });
  }

  test('every generated file starts with the DO NOT EDIT header', () => {
    for (const content of output.files.values()) {
      expect(content.startsWith('// Generated by appfolio-sdk-codegen from spec 2026-12-09. DO NOT EDIT.')).toBe(true);
    }
  });

  test('generation is deterministic', () => {
    const again = generate(buildSpec('2026-12-09'));
    expect([...again.files]).toEqual([...output.files]);
  });
});

describe.skipIf(!hasSpec)('resources and docs', () => {
  test('naming map lists all 169 operations plus the retrieve helpers', () => {
    const map = output.extra.get('packages/appfolio/docs/naming-map.md') as string;
    expect(map.match(/^\| `[A-Za-z]+` \| `appfolio\./gm)).toHaveLength(169);
    expect(map).toContain('| `getGlDetail` | `appfolio.glDetails.list(params)` | `GET /gl_details` |');
    expect(map).toContain('| `bulkCreateBill` | `appfolio.bills.bulkCreate(body)` | `POST /bills/bulk` | deprecated |');
    expect(map).toContain('`appfolio.vendors.retrieve(id)`');
  });

  test('resource class names', () => {
    expect(className('bills')).toBe('Bills');
    expect(className('bills.attachments')).toBe('BillAttachments');
    expect(className('communityAssociations.violations.attachments')).toBe('CommunityAssociationViolationAttachments');
  });

  test('the operations table carries runtime behavior', () => {
    const table = output.files.get('operations.ts') as string;
    expect(table).toContain('"rateClass":"gl_details","concurrency":1');
    const tenants = table.split('\n').find((line) => line.includes('"getTenants":'));
    expect(tenants).toContain('"sensitive":["BirthDate","SocialSecurityNumber"]');
    expect(table).toContain('"deprecated":"Use appfolio.bills.bulkCreateAsync() instead."');
  });

  test('204 responses produce no response type', () => {
    expect([...output.files.values()].join('\n')).not.toMatch(/DeleteResponse/);
  });
});
