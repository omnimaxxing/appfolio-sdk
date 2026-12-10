import { describe, expect, test } from 'vitest';
import { hasPrivateSpec, listOperations, loadSnapshot } from '../src/load.ts';
import { applyOverlays } from '../src/overlay.ts';
import { buildSpec, SpecValidationError, validateSpec } from '../src/spec.ts';
import { stableStringify } from '../src/stable-json.ts';

// AppFolio's spec is private (appfolio-sdk-private): these tests skip in a public clone.
const hasSpec = hasPrivateSpec();
const built = (hasSpec ? buildSpec('2026-12-09') : { paths: {} }) as ReturnType<typeof buildSpec>;
const ops = hasSpec ? listOperations(built) : [];

describe.skipIf(!hasSpec)('built spec', () => {
  test('every one of the 169 operations has a unique resource + method', () => {
    expect(ops).toHaveLength(169);
    const names = ops.map(({ op }) => `${op['x-sdk-resource']}.${op['x-sdk-method']}`);
    expect(new Set(names).size).toBe(169);
  });

  test('the top-level resource tree matches the planned tree', () => {
    const top = new Set(ops.map(({ op }) => String(op['x-sdk-resource']).split('.')[0]));
    expect([...top].sort()).toEqual(
      [
        'bankAccounts',
        'bills',
        'charges',
        'communityAssociations',
        'corporateEntities',
        'corporateGlAccounts',
        'customFields',
        'delinquentCharges',
        'folders',
        'glAccounts',
        'glDetails',
        'inspections',
        'inventories',
        'inventoryLocations',
        'jobs',
        'journalEntries',
        'lateFeePolicies',
        'leads',
        'leases',
        'listings',
        'occupancies',
        'ownerGroups',
        'owners',
        'payables',
        'portfolios',
        'properties',
        'propertyGroups',
        'purchaseOrders',
        'recurringCharges',
        'rentalApplications',
        'showings',
        'tenantLedgers',
        'tenants',
        'unitTypes',
        'units',
        'users',
        'vendors',
        'workOrders',
      ].sort(),
    );
  });

  test('19 operations are async jobs, detected from their { JobId } response', () => {
    expect(ops.filter(({ op }) => op['x-sdk-async-job'])).toHaveLength(19);
  });

  test('every POST/PATCH/PUT is idempotent; GET/DELETE are not marked', () => {
    for (const { method, op } of ops) {
      expect(Boolean(op['x-sdk-idempotent'])).toBe(['post', 'patch', 'put'].includes(method));
    }
  });

  test('gl_details carries the live-verified corrections', () => {
    const gl = built.paths['/gl_details']?.get as Record<string, unknown>;
    expect(gl['x-sdk-required-filters']).toEqual([
      ['DateFrom', 'DateTo', 'PropertyId'],
      ['DateFrom', 'DateTo', 'LastUpdatedOnFrom', 'LastUpdatedOnTo'],
    ]);
    expect(gl['x-sdk-pagination']).toEqual({ style: 'next_page_path', defaultSize: 1500, sizeSettable: false });
    expect(gl['x-sdk-concurrency']).toBe(1);
  });

  test('stable output is byte-identical across builds', () => {
    expect(stableStringify(buildSpec('2026-12-09'))).toBe(stableStringify(built));
  });
});

describe.skipIf(!hasSpec)('validateSpec', () => {
  // Vitest still runs a skipped suite's body to collect its tests, so read lazily.
  const raw = (hasSpec ? loadSnapshot('2026-12-09') : {}) as ReturnType<typeof loadSnapshot>;

  test('an unnamed operation fails the build', () => {
    expect(() => validateSpec(raw)).toThrow(SpecValidationError);
    expect(() => validateSpec(raw)).toThrow(/missing x-sdk-resource/);
  });

  test('collisions fail the build', () => {
    const { document } = applyOverlays(built, [
      {
        file: 'x.overlay.yaml',
        document: {
          overlay: '1.0.0',
          info: { title: 't', version: '1' },
          actions: [{ target: "$.paths['/bills'].post", update: { 'x-sdk-method': 'list' } }],
        },
      },
    ]);
    expect(() => validateSpec(document)).toThrow(/collides/);
  });

  test('a required filter that is not a filter fails the build', () => {
    const { document } = applyOverlays(built, [
      {
        file: 'x.overlay.yaml',
        document: {
          overlay: '1.0.0',
          info: { title: 't', version: '1' },
          actions: [{ target: "$.paths['/vendors'].get", update: { 'x-sdk-required-filters': [['Nope']] } }],
        },
      },
    ]);
    expect(() => validateSpec(document)).toThrow(/"Nope" is not a filter/);
  });
});
