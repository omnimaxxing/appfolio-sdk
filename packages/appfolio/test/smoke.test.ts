import { expect, test } from 'vitest';
import { VERSION } from '../src/index.ts';

test('package entry point loads', () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
});
