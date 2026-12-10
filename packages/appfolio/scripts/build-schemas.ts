/**
 * Build step: writes one JSON Schema file per response type to dist/schemas/<TypeName>.json, plus index.json listing
 * them, for the `appfolio-sdk/schemas/*` export. The source of truth stays src/generated/schemas.ts.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { schemas } from '../src/generated/schemas.ts';

const out = resolve(import.meta.dirname, '..', 'dist', 'schemas');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const names = Object.keys(schemas).sort();
for (const name of names) writeFileSync(join(out, `${name}.json`), `${JSON.stringify(schemas[name], null, 2)}\n`);
writeFileSync(join(out, 'index.json'), `${JSON.stringify(names, null, 2)}\n`);
console.log(`schemas: wrote ${names.length} files to dist/schemas/`);
