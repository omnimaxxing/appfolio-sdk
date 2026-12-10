import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { probeFilters, run } from '../src/bin/cli.ts';
import { operations } from '../src/generated/operations.ts';
import { createMockAppFolio } from '../src/testing/index.ts';
import { resetAll } from './helpers.ts';

const env = {
  APPFOLIO_CLIENT_ID: 'cli-client-id-123456',
  APPFOLIO_CLIENT_SECRET: 'super-secret-value',
  APPFOLIO_DEVELOPER_ID: 'dev-1',
  APPFOLIO_DATABASE_ID: 'db-1',
};

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };
}

async function drive(work: Promise<number>): Promise<number> {
  let code: number | undefined;
  void work.then((c) => {
    code = c;
  });
  for (let i = 0; i < 600 && code === undefined; i++) await vi.advanceTimersByTimeAsync(1000);
  return code as number;
}

beforeEach(() => {
  resetAll();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(Date.parse('2026-12-09T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('appfolio-sdk', () => {
  test('--help and unknown commands', async () => {
    const io = capture();
    expect(await run(['--help'], { ...io, env })).toBe(0);
    expect(io.out.join('\n')).toContain('appfolio-sdk doctor');
    expect(await run(['frobnicate'], { ...io, env })).toBe(2);
    expect(io.err.join('\n')).toContain("Unknown command 'frobnicate'");
  });

  test('doctor probes every read endpoint within budget and reports 403s', async () => {
    const mock = createMockAppFolio({ forbidden: ['leases', 'corporateEntities'] });
    const io = capture();
    const code = await drive(run(['doctor'], { ...io, env, fetch: mock.fetch }));
    expect(code).toBe(0);
    const text = io.out.join('\n');
    const gets = Object.values(operations).filter((m) => m.method === 'GET').length;
    expect(text).toContain(`Probing ${gets} read endpoints: ${gets} requests`);
    expect(text).toMatch(/\/leases\s+✗ 403 not entitled/);
    expect(text).toMatch(/\/gl_details\s+✓ OK/);
    expect(text).toContain('4 not entitled (403), 0 other errors.');
    expect(mock.state.requests).toHaveLength(gets);
    expect(mock.state.requests.every((r) => r.method === 'GET')).toBe(true);
    expect(mock.state.rateLimited).toBe(0);
    expect(text).not.toContain('super-secret-value');
  });

  test('doctor --json is machine-readable', async () => {
    const mock = createMockAppFolio();
    const io = capture();
    expect(await drive(run(['doctor', '--json'], { ...io, env, fetch: mock.fetch }))).toBe(0);
    const report = JSON.parse(io.out.join('\n')) as { database: string; results: { status: string }[] };
    expect(report.database).toBe('db-1');
    expect(report.results.every((r) => r.status === 'ok')).toBe(true);
  });

  test('doctor fails clearly on bad credentials and missing config', async () => {
    const mock = createMockAppFolio({ credentials: [{ clientId: 'other', clientSecret: 'x' }] });
    const io = capture();
    expect(await drive(run(['doctor'], { ...io, env, fetch: mock.fetch }))).toBe(1);
    expect(io.err.join('\n')).toContain('Token request failed');
    const missing = capture();
    expect(await run(['doctor'], { ...missing, env: { APPFOLIO_CLIENT_ID: 'x' } })).toBe(2);
    expect(missing.err.join('\n')).toContain('APPFOLIO_CLIENT_SECRET');
  });

  test('probe filters satisfy required groups and aim at zero rows', () => {
    expect(probeFilters(operations.getBills)).toEqual({ Id: '00000000-0000-4000-8000-000000000000' });
    expect(probeFilters(operations.getGlDetail)).toEqual({
      DateFrom: '2099-01-01',
      DateTo: '2099-01-02',
      PropertyId: '00000000-0000-4000-8000-000000000000',
    });
    expect(probeFilters(operations.getPayables)).toEqual({ CreatedAt: '2099-01-01T00:00:00Z' });
  });

  test('whoami shows who you are, never secrets', async () => {
    const mock = createMockAppFolio();
    const io = capture();
    expect(await drive(run(['whoami'], { ...io, env, fetch: mock.fetch }))).toBe(0);
    const text = io.out.join('\n');
    expect(text).toContain('Auth:         oauth');
    expect(text).toContain('Database ID:  db-1');
    expect(text).toContain('Client ID:    cli-…3456');
    expect(text).toMatch(/Token:\s+valid, expires in 300s/);
    expect(text).not.toContain('super-secret-value');
    expect(text).not.toContain('mock_');
  });

  test('skill install copies the skill, refusing to overwrite without --force', async () => {
    vi.useRealTimers();
    const cwd = mkdtempSync(join(tmpdir(), 'appfolio-skill-'));
    try {
      const io = capture();
      expect(await run(['skill', 'install'], { ...io, env, cwd })).toBe(0);
      const installed = join(cwd, '.claude', 'skills', 'appfolio-sdk', 'SKILL.md');
      expect(existsSync(installed)).toBe(true);
      expect(readFileSync(installed, 'utf8')).toContain('name: appfolio-sdk');
      expect(await run(['skill', 'install'], { ...io, env, cwd })).toBe(1);
      expect(io.err.join('\n')).toContain('--force');
      expect(await run(['skill', 'install', '--force'], { ...io, env, cwd })).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
