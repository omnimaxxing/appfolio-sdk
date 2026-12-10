/**
 * Overlap guard (`pnpm descriptions:check`): nothing public may reuse AppFolio's documentation text.
 *
 * The corpus is every description, summary and example in AppFolio's spec snapshot, plus its changelog. A public
 * file fails on:
 *  - a run of 6 or more words shared with the corpus (case and punctuation ignored);
 *  - a sentence identical to a corpus sentence (any length, so "Unique identifier." counts);
 *  - a reused example value (string examples of 8+ characters: UUIDs, timestamps, URLs, names).
 * The only allowlist is technical strings (URLs, header names, API response text) in
 * packages/codegen/overlap-allowlist.json, each with a reason; they are blanked out before matching.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface Corpus {
  shingles: Set<string>;
  sentences: Set<string>;
  examples: Set<string>;
  /** API names and enum values: facts every client contains. Quoted occurrences are ignored when scanning. */
  interfaceTokens?: Set<string>;
}

export interface Hit {
  file: string;
  line: number;
  kind: 'shared-words' | 'same-sentence' | 'example-value';
  text: string;
}

const SHINGLE = 6;
const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const normalizeSentence = (text: string) => words(text).join(' ');
const sentencesOf = (text: string) =>
  text
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(normalizeSentence)
    .filter((s) => s.length > 0);

/** Removes allow-listed technical strings (URLs, header names, API response text) before matching. */
export function stripAllowed(text: string, allowlist: readonly string[]): string {
  let out = text;
  for (const allowed of allowlist) out = out.split(allowed).join(' ');
  return out;
}

/** Builds the corpus from AppFolio's spec (descriptions, summaries, examples) and changelog. */
export function buildCorpus(
  specJson: unknown,
  changelog: string,
  allowlist: string[] = [],
): Corpus & { allowlist: string[] } {
  const prose: string[] = [changelog];
  const examples = new Set<string>();
  const visit = (node: unknown, key: string) => {
    if (typeof node === 'string') {
      if (key === 'description' || key === 'summary') prose.push(node);
      else if (key === 'example' || key === 'examples' || key === 'value') {
        if (node.length >= 8) examples.add(node);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key);
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        // Everything under an example is example data, whatever its key.
        visit(v, key === 'example' || key === 'examples' ? key : k);
      }
    }
  };
  visit(specJson, '');
  // Names and values that are part of the API itself (fields, enums, operation IDs, paths) are facts any client
  // must contain: never treat them as reused examples.
  const interfaceTokens = new Set<string>();
  const collectInterface = (node: unknown, key: string) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (key === 'enum' && typeof item === 'string') interfaceTokens.add(item);
        collectInterface(item, key);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (key === 'properties' || key === 'paths' || key === 'schemas') interfaceTokens.add(k);
        if (k === 'operationId' && typeof v === 'string') interfaceTokens.add(v);
        collectInterface(v, k);
      }
    }
  };
  collectInterface(specJson, '');
  const looksLikeData = (value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value) || // UUID
    /^\d{4}-\d{2}-\d{2}T/.test(value) || // date-time (plain dates are too generic to count)
    /^https?:\/\//.test(value) || // URL
    /@/.test(value) || // email
    (/^\+?[\d\s().-]{10,}$/.test(value) && !/^\d{4}-\d{2}-\d{2}$/.test(value)) || // phone (not a plain date)
    (/\s/.test(value) && value.length >= 12); // free text
  for (const example of [...examples]) {
    if (interfaceTokens.has(example) || !looksLikeData(example)) examples.delete(example);
  }
  const shingles = new Set<string>();
  const sentences = new Set<string>();
  for (const raw of prose) {
    const text = stripAllowed(raw, allowlist);
    const w = words(text.replace(/<[^>]+>/g, ' '));
    for (let i = 0; i + SHINGLE <= w.length; i++) shingles.add(w.slice(i, i + SHINGLE).join(' '));
    for (const s of sentencesOf(text.replace(/<(?!br)[^>]+>/g, ' '))) sentences.add(s);
  }
  for (const example of [...examples]) if (allowlist.some((a) => example.includes(a))) examples.delete(example);
  return { shingles, sentences, examples, allowlist, interfaceTokens };
}

/** Hits in one text. Reports each line once, with the first reason found. */
export function scanText(text: string, file: string, corpus: Corpus & { allowlist?: string[] }): Hit[] {
  const hits: Hit[] = [];
  text.split('\n').forEach((original, index) => {
    let line = stripAllowed(original, corpus.allowlist ?? []);
    // Endpoint references (`PUT /units/pricing_matrices/bulk/async`) and quoted API names and enum values
    // ('asset' | 'capital' | …, 'PropertyId') are interface facts, not prose.
    if (corpus.interfaceTokens) {
      line = line.replace(/\b(?:GET|POST|PUT|PATCH|DELETE)?\s*(\/[\w/{}.-]+)/g, (match, path: string) =>
        corpus.interfaceTokens?.has(path.replace(/[.,;:]+$/, '')) ? ' ' : match,
      );
      line = line.replace(/(['"`])([^'"`\n]+)\1/g, (match, _q, inner: string) =>
        // An API name or enum value, or a quoted snake_case wire identifier ('inventory_details_created').
        corpus.interfaceTokens?.has(inner) || /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(inner) ? ' ' : match,
      );
    }
    const w = words(line);
    let kind: Hit['kind'] | undefined;
    for (let i = 0; i + SHINGLE <= w.length && !kind; i++) {
      if (corpus.shingles.has(w.slice(i, i + SHINGLE).join(' '))) kind = 'shared-words';
    }
    if (!kind) {
      // Prose sentences of 4+ words. Shorter ones ("Unique identifier.", "Create a bill") are checked strictly in
      // our own description values (checkDescriptionValue), where they are whole values, not fragments of code.
      const prose = line
        .replace(/^[\s*/#>-]+/, '')
        .replace(/`[^`]*`|'[^']*'|"[^"]*"/g, (m) => (/\s/.test(m) ? m : ' '));
      for (const s of sentencesOf(prose)) {
        if (s.split(' ').length >= 4 && corpus.sentences.has(s)) kind = 'same-sentence';
      }
    }
    if (!kind) for (const example of corpus.examples) if (line.includes(example)) kind = 'example-value';
    if (kind) hits.push({ file, line: index + 1, kind, text: original.trim().slice(0, 160) });
  });
  return hits;
}

/** Our own descriptions are whole values: any of them equal to an AppFolio sentence fails, however short. */
export function checkDescriptionValue(value: string, corpus: Corpus): boolean {
  return sentencesOf(value).some((s) => corpus.sentences.has(s));
}

const TEXT_FILE = /\.(ts|tsx|js|mjs|cjs|json|md|txt|yaml|yml|d\.ts|map)$/;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    // Installed dependencies and git internals aren't ours to scan (an unpacked tarball has neither).
    if (name === 'node_modules' || name === '.git') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/** Scans tracked public files (or every file under `dir`, for an unpacked tarball). */
export function scanTree(root: string, corpus: Corpus, options: { tracked?: boolean; exclude?: RegExp } = {}): Hit[] {
  const files = options.tracked
    ? execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
        .map((f) => join(root, f))
    : filesUnder(root);
  const hits: Hit[] = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (options.exclude?.test(rel) || !TEXT_FILE.test(file) || !existsSync(file)) continue;
    hits.push(...scanText(readFileSync(file, 'utf8'), rel, corpus));
  }
  return hits;
}

/** The public/private split: paths that live in the private companion repo, never in the public one. */
export const PRIVATE_PATHS =
  /^(spec\/(snapshots|build|diffs|observed)\/|reference\/|PLAN\.md|PROGRESS\.md|evals\/runs\/)/;

/**
 * `pnpm descriptions:check [dir]`: scans the public tree (git-tracked files outside PRIVATE_PATHS), or every file
 * under `dir` (an unpacked npm tarball), against AppFolio's spec. Exit code 1 on any hit.
 */
export function overlapCheck(root: string, specDir: string, dir?: string): number {
  if (!existsSync(join(specDir, 'CURRENT'))) {
    throw new Error(
      `descriptions:check compares against AppFolio's spec, which isn't available (looked in ${specDir}). ` +
        'Check out appfolio-sdk-private next to this repo, or set APPFOLIO_SPEC_DIR.',
    );
  }
  const current = readFileSync(join(specDir, 'CURRENT'), 'utf8').trim();
  const spec = JSON.parse(readFileSync(join(specDir, 'snapshots', current, 'openapi.json'), 'utf8')) as unknown;
  const changelog = readFileSync(join(specDir, 'snapshots', current, 'changelog.md'), 'utf8');
  const allowlist = (
    JSON.parse(readFileSync(join(root, 'packages', 'codegen', 'overlap-allowlist.json'), 'utf8')) as { text: string }[]
  ).map((a) => a.text);
  const corpus = buildCorpus(spec, changelog, allowlist);
  const hits = dir ? scanTree(dir, corpus) : scanTree(root, corpus, { tracked: true, exclude: PRIVATE_PATHS });
  for (const hit of hits.slice(0, 200)) console.error(`${hit.file}:${hit.line} [${hit.kind}] ${hit.text}`);
  if (hits.length) {
    console.error(`descriptions:check: ${hits.length} line(s) reuse AppFolio's documentation text.`);
    return 1;
  }
  console.log(`descriptions:check: no AppFolio documentation text in ${dir ?? 'the public tree'}.`);
  return 0;
}
