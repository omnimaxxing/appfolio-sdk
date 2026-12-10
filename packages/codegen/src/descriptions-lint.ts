/**
 * `pnpm descriptions:lint [resource]`: checks spec/descriptions against what the generator actually asks for.
 *  - unknown keys (an operationId, type path or field name that doesn't exist) are errors;
 *  - any value identical to an AppFolio sentence, or sharing 6+ words with AppFolio's text, is an error
 *    (needs the private spec; only OUR text is printed, never AppFolio's);
 *  - values over 160 characters are errors;
 *  - coverage: fields and operations with no text of ours (a blank "" counts as a deliberate choice).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDescriptions } from './descriptions.ts';
import { generate } from './generate.ts';
import { hasPrivateSpec, REPO_ROOT, SPEC_DIR } from './load.ts';
import { buildCorpus, checkDescriptionValue, scanText } from './overlap.ts';
import { readBuiltSpec } from './spec.ts';

export function descriptionsLint(resource?: string): number {
  const descriptions = loadDescriptions();
  const doc = readBuiltSpec();
  generate(doc, descriptions);
  const ops = new Map<string, string>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const op of Object.values(item) as Record<string, unknown>[]) {
      if (op && typeof op === 'object' && typeof op.operationId === 'string') {
        ops.set(op.operationId, String(op['x-sdk-resource'] ?? path).split('.')[0] as string);
      }
    }
  }
  const askedKeys = new Set(descriptions.asked.map((a) => `${a.typePath}.${a.wireName}`));
  const askedFieldsByRoot = new Map<string, Set<string>>();
  for (const a of descriptions.asked) {
    const root = a.resource.split('.')[0] as string;
    askedFieldsByRoot.set(root, (askedFieldsByRoot.get(root) ?? new Set()).add(a.wireName));
  }
  const allFields = new Set(descriptions.asked.map((a) => a.wireName));
  const errors: string[] = [];
  const inScope = (file: string) => !resource || file === resource || (file === '_common' && !resource);
  let corpus: ReturnType<typeof buildCorpus> | undefined;
  if (hasPrivateSpec()) {
    const current = readFileSync(join(SPEC_DIR, 'CURRENT'), 'utf8').trim();
    const allow = (
      JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'codegen', 'overlap-allowlist.json'), 'utf8')) as {
        text: string;
      }[]
    ).map((a) => a.text);
    corpus = buildCorpus(
      JSON.parse(readFileSync(join(SPEC_DIR, 'snapshots', current, 'openapi.json'), 'utf8')) as unknown,
      readFileSync(join(SPEC_DIR, 'snapshots', current, 'changelog.md'), 'utf8'),
      allow,
    );
  }
  for (const entry of descriptions.entries.filter((e) => inScope(e.file))) {
    const where = `spec/descriptions/${entry.file}.yaml ${entry.kind} ${entry.key}`;
    if (entry.kind === 'operation' && !ops.has(entry.key)) errors.push(`${where}: unknown operationId`);
    if (entry.kind === 'type' && !askedKeys.has(entry.key)) errors.push(`${where}: no such type path and field`);
    if (entry.kind === 'field') {
      const known = entry.file === '_common' ? allFields : askedFieldsByRoot.get(entry.file);
      if (!known?.has(entry.key)) errors.push(`${where}: no field with this name in ${entry.file}`);
    }
    if (entry.value.length > 160) errors.push(`${where}: longer than 160 characters`);
    if (corpus && entry.value) {
      if (checkDescriptionValue(entry.value, corpus) || scanText(entry.value, where, corpus).length) {
        errors.push(`${where}: too close to AppFolio's documentation, reword: "${entry.value}"`);
      }
    }
  }
  // Coverage for the resource (or everything).
  const asked = descriptions.asked.filter((a) => !resource || a.resource.split('.')[0] === resource);
  const unique = new Map<string, boolean>();
  for (const a of asked)
    unique.set(`${a.typePath}.${a.wireName}`, (unique.get(`${a.typePath}.${a.wireName}`) ?? false) || a.found);
  const missingFields = [...unique].filter(([, found]) => !found).map(([key]) => key);
  const scopedOps = [...ops].filter(([, root]) => !resource || root === resource).map(([id]) => id);
  const missingOps = scopedOps.filter((id) => !descriptions.operation(id)?.summary);
  for (const e of errors) console.error(e);
  console.log(
    `descriptions:lint${resource ? ` ${resource}` : ''}: ${unique.size - missingFields.length}/${unique.size} fields and ${scopedOps.length - missingOps.length}/${scopedOps.length} operations have our text; ${errors.length} error(s).`,
  );
  if (missingOps.length) console.log(`  operations without a summary: ${missingOps.join(', ')}`);
  if (missingFields.length)
    console.log(
      `  fields without text (add one, or "" for none): ${missingFields.slice(0, 400).join(', ')}${missingFields.length > 400 ? ', …' : ''}`,
    );
  return errors.length ? 1 : 0;
}
