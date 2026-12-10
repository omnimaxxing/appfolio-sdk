import { describe, expect, test } from 'vitest';
import {
  EPOCH,
  formatDate,
  formatDateTime,
  parseAmount,
  parseAmountCents,
  parseAppFolioDate,
  redact,
  syncCursor,
} from '../src/index.ts';

describe('amounts', () => {
  test('parseAmount handles separators, currency and negatives', () => {
    expect(parseAmount('1,234.56')).toBe(1234.56);
    expect(parseAmount('$1,000')).toBe(1000);
    expect(parseAmount('(12.50)')).toBe(-12.5);
    expect(parseAmount('-0.75')).toBe(-0.75);
    expect(parseAmount(3.5)).toBe(3.5);
    expect(() => parseAmount('abc')).toThrow(TypeError);
    expect(parseAmount('')).toBe(0);
    expect(parseAmountCents('  ')).toBe(0);
    expect(() => parseAmount('.')).toThrow(TypeError);
  });

  test('parseAmountCents is exact integer cents', () => {
    expect(parseAmountCents('1,234.56')).toBe(123456);
    expect(parseAmountCents('0.1')).toBe(10);
    expect(parseAmountCents('19.99')).toBe(1999);
    expect(parseAmountCents('(5.005)')).toBe(-501);
    expect(parseAmountCents('-0.00')).toBe(0);
    expect(parseAmountCents('12')).toBe(1200);
    // 0.1 + 0.2 style drift never happens:
    expect(parseAmountCents('1,000,000.07')).toBe(100000007);
  });
});

describe('dates', () => {
  test('parseAppFolioDate turns gl_details MM/DD/YYYY and ISO into YYYY-MM-DD', () => {
    expect(parseAppFolioDate('08/27/2026')).toBe('2026-08-27');
    expect(parseAppFolioDate('8/7/2026')).toBe('2026-08-07');
    expect(parseAppFolioDate('2026-08-27')).toBe('2026-08-27');
    expect(parseAppFolioDate('2026-08-27T10:00:00Z')).toBe('2026-08-27');
    expect(() => parseAppFolioDate('27.08.2026')).toThrow(TypeError);
  });

  test('formatters use AppFolio formats in UTC without milliseconds', () => {
    const date = new Date('2026-03-04T05:06:07.890Z');
    expect(formatDateTime(date)).toBe('2026-03-04T05:06:07Z');
    expect(formatDate(date)).toBe('2026-03-04');
    expect(EPOCH).toBe('1970-01-01T00:00:00Z');
  });

  test('syncCursor: epoch the first time, start-of-sync minus the overlap next time', () => {
    const now = new Date('2026-06-01T12:00:00Z');
    expect(syncCursor(undefined, now)).toEqual({ since: EPOCH, next: '2026-06-01T11:59:00Z' });
    expect(syncCursor(undefined, now, { overlapSeconds: 1 }).next).toBe('2026-06-01T11:59:59Z');
    expect(syncCursor(null, now).since).toBe(EPOCH);
    expect(syncCursor('2026-05-01T00:00:00Z', now).since).toBe('2026-05-01T00:00:00Z');
    expect(syncCursor(new Date('2026-05-01T00:00:00.500Z'), now).since).toBe('2026-05-01T00:00:00Z');
  });
});

test('redact is exported from the root', () => {
  expect(redact({ SocialSecurityNumber: '1' })).toEqual({ SocialSecurityNumber: '[redacted]' });
});
