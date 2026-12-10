import { describe, expect, test } from 'vitest';
import { extractBlocks } from '../src/docs-check.ts';

describe('docs-check block extraction', () => {
  test('ts/tsx blocks with their 1-based start line; other fences and skipped blocks ignored', () => {
    const markdown = [
      '# Title', // 1
      '```ts', // 2
      'const a = 1;', // 3
      '```', // 4
      '```sh', // 5
      '```ts', // 6: inside a sh block, not a ts fence
      '```', // 7
      '<!-- docs-check: skip -->', // 8
      '', // 9
      '```ts', // 10
      'not: valid', // 11
      '```', // 12
      '```tsx', // 13
      'const b = <div />;', // 14
      '```', // 15
    ].join('\n');
    expect(extractBlocks(markdown)).toEqual([
      { code: 'const a = 1;', line: 3, lang: 'ts' },
      { code: 'const b = <div />;', line: 14, lang: 'tsx' },
    ]);
  });
});
