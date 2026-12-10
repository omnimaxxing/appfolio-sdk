/**
 * `pnpm docs:check`: type-checks every ```ts / ```tsx block in the SDK's published docs against the SDK source.
 *
 * Each block becomes its own module in packages/appfolio/.docs-check/ (gitignored; inside the package so
 * `appfolio-sdk` resolves to itself). Names a snippet assumes without declaring (`appfolio`, `vendorId`, `db`, …)
 * come from docs-check/fixtures.d.ts as typed globals; a block's own declaration shadows them. A new undeclared
 * name fails the check until it is added to the fixtures or the snippet declares it.
 *
 * Skip a block that is deliberately not valid TypeScript by putting `<!-- docs-check: skip -->` on the line before it.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';

interface Block {
  source: string;
  line: number;
  file: string;
}

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

export function extractBlocks(markdown: string): { code: string; line: number; lang: string }[] {
  const lines = markdown.split('\n');
  const blocks: { code: string; line: number; lang: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(ts|tsx|typescript)\s*$/.exec(lines[i] ?? '');
    if (!open) {
      if (/^```/.test(lines[i] ?? '')) {
        // Skip over any other fenced block so its contents aren't mistaken for fences.
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) i++;
      }
      continue;
    }
    let previous = i - 1;
    while (previous >= 0 && (lines[previous] ?? '').trim() === '') previous--;
    const skip = previous >= 0 && /<!--\s*docs-check:\s*skip\s*-->/.test(lines[previous] ?? '');
    const start = i + 1;
    i++;
    while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) i++;
    if (!skip) blocks.push({ code: lines.slice(start, i).join('\n'), line: start + 1, lang: open[1] ?? 'ts' });
  }
  return blocks;
}

export function docsCheck(root: string): number {
  const pkg = join(root, 'packages', 'appfolio');
  const out = join(pkg, '.docs-check');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const sources = [
    join(pkg, 'AGENTS.md'),
    join(pkg, 'README.md'),
    ...markdownFiles(join(pkg, 'docs')),
    ...markdownFiles(join(pkg, 'skill')),
  ].filter((f) => existsSync(f));

  const blocks = new Map<string, Block>();
  for (const file of sources) {
    const rel = relative(pkg, file);
    extractBlocks(readFileSync(file, 'utf8')).forEach((block, index) => {
      const name = `${rel.replace(/[/.]/g, '_')}__${index + 1}.${block.lang === 'tsx' ? 'tsx' : 'ts'}`;
      // `export {}` keeps every block a module (no accidental globals shared between snippets).
      writeFileSync(join(out, name), `${block.code}\nexport {};\n`);
      blocks.set(name, { source: block.code, line: block.line, file: rel });
    });
  }
  // Fixtures (typed globals) and stubs for framework modules: '@/lib/appfolio' (Next.js) and Convex's `_generated/*`.
  const fixtures = join(root, 'packages', 'codegen', 'docs-check');
  copyFileSync(join(fixtures, 'fixtures.d.ts'), join(out, 'fixtures.d.ts'));
  cpSync(join(fixtures, 'stubs', 'lib'), join(out, 'stubs', 'lib'), { recursive: true });
  cpSync(join(fixtures, 'stubs', '_generated'), join(out, '_generated'), { recursive: true });
  writeFileSync(
    join(out, 'tsconfig.json'),
    `${JSON.stringify(
      {
        extends: '../../../tsconfig.base.json',
        compilerOptions: {
          // Snippets are app code (Next.js, Convex): bundler resolution, like those apps compile it.
          module: 'ESNext',
          moduleResolution: 'Bundler',
          paths: { '@/*': ['./stubs/*'] },
          noEmit: true,
          lib: ['ES2023', 'DOM', 'DOM.Iterable'],
          types: ['node'],
          jsx: 'preserve',
          allowUnreachableCode: true,
        },
        // Explicit list: include globs skip files under dot-directories.
        files: ['fixtures.d.ts', ...blocks.keys()],
      },
      null,
      2,
    )}\n`,
  );

  const tsc = join(root, 'node_modules', '.bin', 'tsc');
  const result = spawnSync(tsc, ['-p', join(out, 'tsconfig.json'), '--pretty', 'false'], { encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const errors: string[] = [];
  for (const line of output.split('\n')) {
    const match = /^(?:.*[\\/])?\.docs-check[\\/]([^(]+)\((\d+),(\d+)\): (error TS\d+: .*)$/.exec(line);
    if (!match) {
      if (line.trim() && !/^\s/.test(line)) errors.push(line);
      continue;
    }
    const [, name = '', row = '0', col = '0', message = ''] = match;
    const block = blocks.get(name);
    errors.push(
      block
        ? `packages/appfolio/${block.file}:${block.line + Number(row) - 1}:${col}  ${message}`
        : `${name}(${row},${col}): ${message}`,
    );
  }
  if (result.status !== 0 || errors.length) {
    console.error(errors.join('\n'));
    console.error(`docs-check: ${errors.length} error(s) in ${blocks.size} code blocks from ${sources.length} files.`);
    return 1;
  }
  console.log(`docs-check: ${blocks.size} code blocks from ${sources.length} files type-check.`);
  return 0;
}

if (import.meta.main) process.exit(docsCheck(resolve(import.meta.dirname, '..', '..', '..')));
