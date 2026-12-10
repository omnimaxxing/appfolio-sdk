import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { LoadedOverlay, OverlayDocument } from './overlay.ts';

export const REPO_ROOT = resolve(import.meta.dirname, '../../..');
/** Public: our overlays and our own descriptions. */
export const OVERLAY_DIR = join(REPO_ROOT, 'spec', 'overlays');
export const DESCRIPTIONS_DIR = join(REPO_ROOT, 'spec', 'descriptions');

/**
 * Private: AppFolio's spec (CURRENT, snapshots/, build/, diffs/, observed/). It lives in the companion repo
 * `appfolio-sdk-private`, checked out next to this one; `APPFOLIO_SPEC_DIR` overrides. Before the split it was `spec/`.
 */
export function privateSpecDir(): string {
  const fromEnv = process.env.APPFOLIO_SPEC_DIR;
  if (fromEnv) return resolve(fromEnv);
  const sibling = resolve(REPO_ROOT, '..', 'appfolio-sdk-private', 'spec');
  if (existsSync(join(sibling, 'CURRENT'))) return sibling;
  return join(REPO_ROOT, 'spec');
}
export const SPEC_DIR = privateSpecDir();
export const BUILD_SPEC_PATH = join(SPEC_DIR, 'build', 'appfolio.openapi.json');

/** Whether AppFolio's spec is available (it isn't in a public clone: generated output is committed instead). */
export function hasPrivateSpec(): boolean {
  return existsSync(join(SPEC_DIR, 'CURRENT'));
}

export type HttpMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';
export const HTTP_METHODS: readonly HttpMethod[] = ['get', 'post', 'patch', 'put', 'delete'];

/** Loose OpenAPI 3.0 shape: only what the pipeline reads is typed. */
export interface OpenAPIDocument {
  openapi: string;
  info: { title?: string; version?: string; description?: string; [key: string]: unknown };
  paths: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}

export function currentSnapshotDate(): string {
  if (!hasPrivateSpec()) {
    throw new Error(
      `AppFolio's spec isn't available (looked in ${SPEC_DIR}). It's private: check out appfolio-sdk-private next to this repo, or set APPFOLIO_SPEC_DIR.`,
    );
  }
  return readFileSync(join(SPEC_DIR, 'CURRENT'), 'utf8').trim();
}

export function snapshotDir(date: string): string {
  const dir = join(SPEC_DIR, 'snapshots', date);
  if (!existsSync(dir)) throw new Error(`No spec snapshot for ${date} (expected ${dir})`);
  return dir;
}

export function loadSnapshot(date: string): OpenAPIDocument {
  return JSON.parse(readFileSync(join(snapshotDir(date), 'openapi.json'), 'utf8')) as OpenAPIDocument;
}

/** The changelog markdown shipped with a snapshot, if it has one. */
export function loadChangelog(date: string): string | undefined {
  const file = join(snapshotDir(date), 'changelog.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** Every `*.overlay.yaml` in `dir`, in filename order. */
export function loadOverlays(dir: string = OVERLAY_DIR): LoadedOverlay[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.overlay.yaml'))
    .sort()
    .map((file) => ({ file, document: parseYaml(readFileSync(join(dir, file), 'utf8')) as OverlayDocument }));
}

/** Every operation in document order. */
export function listOperations(
  doc: OpenAPIDocument,
): { path: string; method: HttpMethod; op: Record<string, unknown> }[] {
  const out: { path: string; method: HttpMethod; op: Record<string, unknown> }[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (op && typeof op === 'object') out.push({ path, method, op: op as Record<string, unknown> });
    }
  }
  return out;
}
