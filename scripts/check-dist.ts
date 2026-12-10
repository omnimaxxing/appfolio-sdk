/**
 * Verifies the *built* package the way a consumer sees it: no `appfolio-sdk-source` condition, no
 * allowImportingTsExtensions, full lib checking. Builds, then:
 *   1. imports every export subpath from plain Node;
 *   2. type-checks a scratch consumer with NodeNext and with Bundler resolution (Next.js).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const pkgDir = join(root, 'packages', 'appfolio');
const tsc = join(root, 'node_modules', '.bin', 'tsc');
const run = (cmd: string, args: string[], cwd: string) =>
  execFileSync(cmd, args, { cwd, stdio: 'pipe', encoding: 'utf8' });

rmSync(join(pkgDir, 'dist'), { recursive: true, force: true });
run(tsc, ['-p', 'tsconfig.build.json'], pkgDir);
run(process.execPath, ['scripts/build-schemas.ts'], pkgDir);

const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
const subpaths = Object.keys(pkg.exports).filter((key) => key !== './package.json' && !key.includes('*'));
const dir = mkdtempSync(join(tmpdir(), 'appfolio-consumer-'));
try {
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  symlinkSync(pkgDir, join(dir, 'node_modules', 'appfolio-sdk'));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  const specifiers = subpaths.map((s) => (s === '.' ? 'appfolio-sdk' : `appfolio-sdk/${s.slice(2)}`));
  const probe = `for (const s of ${JSON.stringify(specifiers)}) { const m = await import(s); if (!Object.keys(m).length) throw new Error(s + ' has no exports'); }
const { AppFolio } = await import('appfolio-sdk');
const c = new AppFolio({ clientId: 'a', clientSecret: 'b', developerId: 'c', databaseId: 'd', logLevel: 'off' });
if (typeof c.bills.attachments.create !== 'function') throw new Error('resources missing');
const vendor = (await import('appfolio-sdk/schemas/Vendor.json', { with: { type: 'json' } })).default;
if (vendor.title !== 'Vendor' || !vendor.properties.Id) throw new Error('the ./schemas/* export is broken');`;
  writeFileSync(join(dir, 'probe.mjs'), probe);
  run(process.execPath, ['probe.mjs'], dir);
  console.log(`dist: ${specifiers.length} subpaths import from plain Node, plus appfolio-sdk/schemas/*.json`);
  const help = run(process.execPath, [join(pkgDir, 'dist', 'bin', 'appfolio-sdk.js'), '--help'], dir);
  if (!help.includes('appfolio-sdk doctor')) throw new Error('the built CLI did not print its help');
  console.log('dist: the appfolio-sdk bin runs');

  writeFileSync(
    join(dir, 'app.ts'),
    `import { AppFolio, NotFoundError, parseAmountCents, type Bill, type JobResult } from 'appfolio-sdk';
import { toFile } from 'appfolio-sdk/node';
import { formatDate } from 'appfolio-sdk/utils';
const appfolio = new AppFolio();
export async function run(): Promise<number> {
  const bills: Bill[] = await appfolio.bills.list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH } }).toArray({ limit: 1 });
  const line: AppFolio.Bill.LineItem | undefined = bills[0]?.LineItems?.[0];
  const job = await appfolio.charges.bulkCreateAsync({ data: [] });
  const result: JobResult = await job.wait();
  void toFile; void NotFoundError; void formatDate; void result;
  return parseAmountCents(line?.Amount ?? '0');
}
`,
  );
  for (const resolution of ['NodeNext', 'Bundler']) {
    const module = resolution === 'NodeNext' ? 'NodeNext' : 'ESNext';
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module,
          moduleResolution: resolution,
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ['app.ts'],
      }),
    );
    run(tsc, ['-p', '.'], dir);
    console.log(`dist: consumer type-checks with moduleResolution ${resolution}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
