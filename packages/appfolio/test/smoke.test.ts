import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { VERSION } from '../src/index.ts';

test('package entry point loads', () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
});

test('VERSION (sent in the User-Agent) matches package.json', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string };
  expect(VERSION).toBe(pkg.version);
});
