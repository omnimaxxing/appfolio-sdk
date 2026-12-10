import { relative } from 'node:path';
import { descriptionsLint } from './descriptions-lint.ts';
import { docsCheck } from './docs-check.ts';
import { generateAndWrite } from './generate.ts';
import { REPO_ROOT, SPEC_DIR } from './load.ts';
import { overlapCheck } from './overlap.ts';
import { buildSpec, writeBuiltSpec } from './spec.ts';

const [command, ...args] = process.argv.slice(2);
const rel = (file: string) => relative(REPO_ROOT, file);

async function main(): Promise<void> {
  switch (command) {
    case 'apply': {
      const file = writeBuiltSpec(buildSpec());
      console.log(`spec: wrote ${rel(file)}`);
      break;
    }
    case 'gen': {
      const doc = buildSpec();
      console.log(`spec: wrote ${rel(writeBuiltSpec(doc))}`);
      const written = generateAndWrite(doc);
      console.log(`gen: wrote ${written.length} files`);
      break;
    }
    case 'diff': {
      const { runSpecDiff } = await import('./diff.ts');
      const [from, to] = args;
      if (!from || !to) throw new Error('Usage: pnpm spec:diff <old-date> <new-date>');
      console.log(`spec-diff: wrote ${rel(runSpecDiff(from, to))}`);
      break;
    }
    case 'docs-check':
      process.exitCode = docsCheck(REPO_ROOT);
      break;
    case 'descriptions-lint':
      process.exitCode = descriptionsLint(args[0]);
      break;
    case 'descriptions-check':
      process.exitCode = overlapCheck(REPO_ROOT, SPEC_DIR, args[0]);
      break;
    default:
      throw new Error(`Unknown command: ${command ?? '(none)'}. Expected gen | apply | diff | docs-check.`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
