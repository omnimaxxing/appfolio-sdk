/**
 * OpenAPI Overlay 1.0 / 1.1 applier.
 *
 * Supported actions: `update` (deep merge), `remove`, and 1.1 `copy`.
 * Merge rules (per the Overlay spec):
 *   - object target + object update: properties merge recursively; non-object values replace.
 *   - array target: the update is appended (an array update appends each element).
 *   - primitive target: replaced by the update.
 * A target that matches nothing is an error by default: it means the spec changed under us.
 */
import { type PathMatch, queryJsonPath } from './jsonpath.ts';

export interface OverlayAction {
  target: string;
  description?: string;
  update?: unknown;
  remove?: boolean;
  copy?: string;
}

export interface OverlayDocument {
  overlay: string;
  info: { title: string; version: string };
  extends?: string;
  actions: OverlayAction[];
}

export interface LoadedOverlay {
  /** File name, used in error messages. */
  file: string;
  document: OverlayDocument;
}

export interface MissingTarget {
  file: string;
  actionIndex: number;
  target: string;
  description: string | undefined;
}

export class OverlayError extends Error {
  readonly file: string;
  readonly actionIndex: number;
  readonly target: string;
  constructor(file: string, actionIndex: number, target: string, detail: string) {
    super(`${file} action #${actionIndex} (${target}): ${detail}`);
    this.name = 'OverlayError';
    this.file = file;
    this.actionIndex = actionIndex;
    this.target = target;
  }
}

export interface ApplyOptions {
  /** 'throw' (default) fails on a target that matches nothing; 'collect' records it and continues. */
  onMissingTarget?: 'throw' | 'collect';
}

export interface ApplyResult<T> {
  document: T;
  missing: MissingTarget[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function deepMerge(target: Record<string, unknown>, update: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(update)) {
    const existing = target[key];
    if (isPlainObject(existing) && isPlainObject(value)) deepMerge(existing, value);
    else target[key] = clone(value);
  }
}

function applyUpdate(match: PathMatch, update: unknown): unknown {
  const node = match.value;
  if (Array.isArray(node)) {
    if (Array.isArray(update)) node.push(...clone(update));
    else node.push(clone(update));
    return undefined;
  }
  if (isPlainObject(node) && isPlainObject(update)) {
    deepMerge(node, update);
    return undefined;
  }
  // Primitive (or type-changing) replacement: write through the parent.
  if (match.parent === undefined || match.key === undefined) return clone(update);
  (match.parent as Record<string | number, unknown>)[match.key] = clone(update);
  return undefined;
}

function validateOverlay(file: string, document: OverlayDocument): void {
  if (!document || typeof document.overlay !== 'string' || !/^1\.[01]\.\d+$/.test(document.overlay)) {
    throw new OverlayError(file, -1, '$', `unsupported or missing "overlay" version: ${String(document?.overlay)}`);
  }
  if (!Array.isArray(document.actions)) throw new OverlayError(file, -1, '$', '"actions" must be an array');
  document.actions.forEach((action, index) => {
    if (typeof action?.target !== 'string') throw new OverlayError(file, index, '?', 'action has no target');
    const verbs = [action.update !== undefined, action.remove === true, action.copy !== undefined].filter(Boolean);
    if (verbs.length !== 1) {
      throw new OverlayError(file, index, action.target, 'exactly one of update / remove: true / copy is required');
    }
    if (action.copy !== undefined && !document.overlay.startsWith('1.1')) {
      throw new OverlayError(file, index, action.target, '"copy" needs overlay: 1.1.0');
    }
  });
}

/** Applies overlays in order to a clone of `input`. */
export function applyOverlays<T>(input: T, overlays: LoadedOverlay[], options: ApplyOptions = {}): ApplyResult<T> {
  let document = clone(input) as unknown;
  const missing: MissingTarget[] = [];
  for (const { file, document: overlay } of overlays) {
    validateOverlay(file, overlay);
    overlay.actions.forEach((action, actionIndex) => {
      const matches = queryJsonPath(document, action.target);
      if (matches.length === 0) {
        const entry = { file, actionIndex, target: action.target, description: action.description };
        if (options.onMissingTarget === 'collect') {
          missing.push(entry);
          return;
        }
        throw new OverlayError(file, actionIndex, action.target, 'target matches nothing (did the spec change?)');
      }
      if (action.remove) {
        // Remove array elements back to front so earlier indexes stay valid.
        const ordered = [...matches].sort((a, b) =>
          typeof a.key === 'number' && typeof b.key === 'number' ? b.key - a.key : 0,
        );
        for (const match of ordered) {
          if (match.parent === undefined) throw new OverlayError(file, actionIndex, action.target, 'cannot remove $');
          if (Array.isArray(match.parent)) match.parent.splice(match.key as number, 1);
          else delete match.parent[match.key as string];
        }
        return;
      }
      let update = action.update;
      if (action.copy !== undefined) {
        const sources = queryJsonPath(document, action.copy);
        if (sources.length !== 1) {
          throw new OverlayError(
            file,
            actionIndex,
            action.target,
            `copy source ${action.copy} must match exactly one node (matched ${sources.length})`,
          );
        }
        update = (sources[0] as PathMatch).value;
      }
      for (const match of matches) {
        const replacedRoot = applyUpdate(match, update);
        if (replacedRoot !== undefined) document = replacedRoot;
      }
    });
  }
  return { document: document as T, missing };
}
