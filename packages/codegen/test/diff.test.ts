import { describe, expect, test } from 'vitest';
import { changelogBetween, diffSpecs, renderDiff } from '../src/diff.ts';
import { hasPrivateSpec, loadChangelog, loadOverlays, loadSnapshot } from '../src/load.ts';

const hasSpec = hasPrivateSpec();
const diff = (
  hasSpec
    ? diffSpecs('2026-04-24', '2026-12-09', loadSnapshot('2026-04-24'), loadSnapshot('2026-12-09'), {
        changelog: loadChangelog('2026-12-09'),
        overlays: loadOverlays(),
      })
    : undefined
) as ReturnType<typeof diffSpecs>;
const changeFor = (key: string) => diff.changed.find((c) => c.key === key)?.changes ?? [];

describe.skipIf(!hasSpec)('spec diff 2026-04-24 → 2026-12-09', () => {
  test('operation counts reconcile with the snapshots (151 → 169)', () => {
    expect(151 + diff.added.length - diff.removed.length).toBe(169);
  });

  test('endpoints the changelog says were added show up as added', () => {
    const added = diff.added.map((a) => a.key);
    // 11/20/2026: List All Bill Attachments; Create/Update Purchase Order; Unit Types photos.
    expect(added).toEqual(
      expect.arrayContaining([
        'GET /bills/attachments',
        'POST /purchase_orders',
        'PATCH /purchase_orders/{}',
        'GET /unit_types/photos',
        'GET /unit_types/marketing_photos',
        'GET /corporate_entities/attachments',
      ]),
    );
  });

  test('attribute additions from the changelog show up on the right operation', () => {
    // 11/18/2026: Added PaidStatus and Balance to List All Bills.
    expect(changeFor('GET /bills')).toEqual(
      expect.arrayContaining([
        'response: added `data[].PaidStatus` (string)',
        'response: added `data[].Balance` (string(decimal))',
      ]),
    );
    // The changelog drops the tenant ledgers page parameter.
    expect(changeFor('GET /tenant_ledgers')).toContain('parameter removed: `query:page`');
  });

  test('changelog entries are limited to the date range, newest first', () => {
    expect(diff.changelog.length).toBeGreaterThan(0);
    expect(diff.changelog.every((e) => e.date > '2026-04-24' && e.date <= '2026-12-09')).toBe(true);
    expect(diff.changelog[0]?.date).toBe('2026-11-25');
  });

  test('current overlays match the newer snapshot cleanly', () => {
    expect(diff.overlayMissing).toEqual([]);
    expect(diff.validationProblems).toEqual([]);
  });

  test('overlays written for December break against April, and the report says so', () => {
    const reverse = diffSpecs('2026-12-09', '2026-04-24', loadSnapshot('2026-12-09'), loadSnapshot('2026-04-24'), {
      overlays: loadOverlays(),
    });
    expect(reverse.overlayMissing.some((m) => m.target.includes("'/bills/attachments'"))).toBe(true);
    expect(renderDiff(reverse)).toContain('## Overlay breakage against 2026-04-24');
  });

  test('rendering is deterministic', () => {
    expect(renderDiff(diff)).toBe(renderDiff(diff));
  });
});

describe('changelogBetween', () => {
  test('parses ### M/D/YYYY sections and ignores other headings', () => {
    const md = '# November 2026\n\n### 11/25/2026\n\n- a\n- b\n\n### 1/5/2026\n\n- old\n\n# Notes\n- not an entry';
    expect(changelogBetween(md, '2026-01-05', '2026-12-31')).toEqual([{ date: '2026-11-25', lines: ['- a', '- b'] }]);
  });
});
