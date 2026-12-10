import { describe, expect, test } from 'vitest';
import { AppFolio } from '../../packages/appfolio/src/index.ts';
import { createMockAppFolio } from '../../packages/appfolio/src/testing/index.ts';
import { guardFetch, LiveWriteRefusal, practiceTarget, runLiveWrites } from '../live-write.ts';

describe('pnpm test:live:write guards', () => {
  test('refuses without APPFOLIO_LIVE_WRITES=practice, without a practice ID, or when it equals production', () => {
    expect(() => practiceTarget({ APPFOLIO_PRACTICE_DATABASE_ID: 'p' })).toThrow(LiveWriteRefusal);
    expect(() => practiceTarget({ APPFOLIO_LIVE_WRITES: 'yes', APPFOLIO_PRACTICE_DATABASE_ID: 'p' })).toThrow(
      LiveWriteRefusal,
    );
    expect(() => practiceTarget({ APPFOLIO_LIVE_WRITES: 'practice' })).toThrow(/PRACTICE_DATABASE_ID is not set/);
    expect(() =>
      practiceTarget({
        APPFOLIO_LIVE_WRITES: 'practice',
        APPFOLIO_PRACTICE_DATABASE_ID: 'x',
        APPFOLIO_DATABASE_ID: 'x',
      }),
    ).toThrow(/equals/);
    expect(
      practiceTarget({
        APPFOLIO_LIVE_WRITES: 'practice',
        APPFOLIO_PRACTICE_DATABASE_ID: 'p',
        APPFOLIO_DATABASE_ID: 'x',
      }),
    ).toBe('p');
  });

  test('the fetch guard blocks any API request not addressed to the practice database, before sending', async () => {
    let sent = 0;
    const guarded = guardFetch('practice-db', async () => {
      sent++;
      return new Response('{}');
    });
    expect(() =>
      guarded('https://api.appfolio.com/api/v0/vendors', {
        method: 'POST',
        headers: { 'X-AppFolio-Database-ID': 'prod' },
      }),
    ).toThrow(LiveWriteRefusal);
    expect(() => guarded('https://api.appfolio.com/api/v0/vendors')).toThrow(LiveWriteRefusal);
    await guarded('https://api.appfolio.com/api/v0/vendors', { headers: { 'X-AppFolio-Database-ID': 'practice-db' } });
    await guarded('https://api.appfolio.com/oauth/token', { method: 'POST' }); // the token endpoint has no database
    expect(sent).toBe(2);
  });

  test('a client on another database cannot get a request through', async () => {
    const mock = createMockAppFolio({ databases: ['practice-db', 'prod-db'] });
    const wrong = new AppFolio({
      clientId: 'id',
      clientSecret: 's',
      developerId: 'dev',
      databaseId: 'prod-db',
      fetch: guardFetch('practice-db', mock.fetch),
      logLevel: 'off',
      maxRetries: 0,
    });
    await expect(wrong.vendors.notes.create('v', { Body: 'x' })).rejects.toThrow(/not addressed to the practice/);
    expect(mock.state.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/'))).toHaveLength(0);
  });

  test('the full run against the mock: every step completes and records structure only', async () => {
    const mock = createMockAppFolio({ seed: 7, databases: ['practice-db'], records: { vendors: 3, workOrders: 2 } });
    const appfolio = new AppFolio({
      clientId: 'id',
      clientSecret: 's',
      developerId: 'dev',
      databaseId: 'practice-db',
      fetch: guardFetch('practice-db', mock.fetch),
      logLevel: 'off',
    });
    const lines: string[] = [];
    const results = await runLiveWrites(appfolio, (line) => lines.push(line));
    expect(Object.keys(results)).toHaveLength(5);
    for (const [step, value] of Object.entries(results)) expect(value, step).not.toHaveProperty('threw');
    expect(results['idempotency: replay and key reuse']).toMatchObject({
      firstReplayed: false,
      secondReplayed: true,
      sameNoteId: true,
      reuseWithDifferentBody: { threw: 'IdempotencyKeyReuseError', status: 422 },
    });
    expect(results['multipart: work order attachment (created, read back, deleted)']).toMatchObject({
      listedAfterUpload: true,
      nameIsUploadedFilename: true,
      deletedAndGone: true,
    });
    expect(results['async job: vendors.bulkCreate (one valid row, one nameless row)']).toMatchObject({
      counts: { succeeded: 1, failed: 1 },
    });
    expect(lines.join('\n')).toContain('Left in the practice database');
  }, 30_000);
});
