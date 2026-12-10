import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Descriptions, loadDescriptions } from './descriptions.ts';
import { renderApiMd, renderErrorsMd, renderLlmsTxt, renderNamingMap } from './emit/docs.ts';
import { renderOperationsModule } from './emit/metadata.ts';
import { emitResources } from './emit/resources.ts';
import { emitSchemas, renderSchemasModule } from './emit/schemas.ts';
import { emitTypes } from './emit/types.ts';
import { generatedHeader, writeGenerated } from './emit/write.ts';
import { buildIR, type IR, type Operation } from './ir.ts';
import { type OpenAPIDocument, REPO_ROOT } from './load.ts';

export interface GeneratedOutput {
  ir: IR;
  /** Paths relative to packages/appfolio/src/generated. */
  files: Map<string, string>;
  /** Paths relative to the repo root (docs). */
  extra: Map<string, string>;
}

/** Pure: built spec → every generated file. */
export function generate(doc: OpenAPIDocument, descriptions: Descriptions = loadDescriptions()): GeneratedOutput {
  const ir = buildIR(doc);
  applyOperationText(ir, descriptions);
  const header = generatedHeader(ir.snapshot);
  const files = new Map<string, string>();
  const types = emitTypes(ir, header, descriptions);
  for (const [file, content] of types.files) files.set(`types/${file}`, content);
  files.set('schemas.ts', renderSchemasModule(emitSchemas(ir, types.roles), header));
  files.set(
    'meta.ts',
    `${header}\n/** The AppFolio spec snapshot this SDK was generated from. */\nexport const SPEC_VERSION = '${ir.snapshot}';\n`,
  );
  files.set('operations.ts', renderOperationsModule(ir, types.roles, header));
  const resources = emitResources(ir, types.roles, header, types.names);
  for (const [file, content] of resources.files) files.set(file, content);
  const recipesDir = join(REPO_ROOT, 'packages', 'appfolio', 'docs', 'recipes');
  let recipes: { file: string; title: string }[] = [];
  try {
    recipes = readdirSync(recipesDir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((file) => ({
        file,
        title: (/^# (.+)$/m.exec(readFileSync(join(recipesDir, file), 'utf8'))?.[1] ?? file).trim(),
      }));
  } catch {
    // no recipes yet
  }
  const extra = new Map<string, string>([
    ['packages/appfolio/docs/naming-map.md', renderNamingMap(ir)],
    ['packages/appfolio/api.md', renderApiMd(ir, types.roles)],
    ['packages/appfolio/llms.txt', renderLlmsTxt(ir, recipes)],
    ['packages/appfolio/docs/errors.md', renderErrorsMd()],
  ]);
  return { ir, files, extra };
}

export function generateAndWrite(doc: OpenAPIDocument): string[] {
  const output = generate(doc);
  return writeGenerated(output.files, output.extra);
}

const VERBS: Record<string, string> = {
  list: 'List',
  retrieve: 'Get one',
  create: 'Create',
  update: 'Update',
  delete: 'Delete',
  put: 'Replace',
  bulkCreate: 'Create several',
  bulkCreateAsync: 'Create several (async job)',
  bulkUpdate: 'Update several',
  bulkPut: 'Replace several',
  bulkPutAsync: 'Replace several (async job)',
};

/** A neutral summary from the method and resource names, used until spec/descriptions has one. */
export function defaultSummary(op: Operation): string {
  const words = op.resource
    .split('.')
    .map((part) => part.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())
    .join(' ');
  return `${VERBS[op.methodName] ?? op.methodName} ${words}`;
}

/** Our summaries, descriptions and path-parameter text onto the IR (never AppFolio's). */
function applyOperationText(ir: IR, descriptions: Descriptions): void {
  for (const op of ir.operations) {
    const text = descriptions.operation(op.id);
    op.summary = text?.summary ?? defaultSummary(op);
    op.description = text?.description ?? '';
    for (const param of op.pathParams) param.description = text?.params?.[param.wireName] ?? '';
  }
}
