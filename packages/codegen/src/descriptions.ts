/**
 * Our own documentation text (spec/descriptions/*.yaml), written from the API's structure and our observations,
 * never from AppFolio's prose. One file per resource plus `_common.yaml`:
 *
 * ```yaml
 * operations:            # by operationId
 *   getVendors: { summary: List vendors, description: …, params: { vendorId: … } }
 * types:                 # by generated type path (Vendor, Bill.LineItem, VendorListFilters)
 *   Vendor: { CompanyName: … }
 * fields:                # this resource's default for a field name (any of its types)
 *   PaymentType: …
 * ```
 * `_common.yaml` has only `fields`: defaults for every resource (`Id`, `CreatedAt`, …). An empty string means
 * "deliberately no description".
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DESCRIPTIONS_DIR } from './load.ts';

export interface OperationText {
  summary?: string;
  description?: string;
  params?: Record<string, string>;
}

interface DescriptionFile {
  operations?: Record<string, OperationText>;
  types?: Record<string, Record<string, string>>;
  fields?: Record<string, string>;
}

export interface DescriptionEntry {
  file: string;
  kind: 'operation' | 'type' | 'field';
  /** operationId, `TypePath.Field`, or a field name. */
  key: string;
  value: string;
}

export interface Descriptions {
  /** Every text in the YAML files, for linting. */
  readonly entries: DescriptionEntry[];
  operation(id: string): OperationText | undefined;
  /** Lookup order: exact type entry, then `overlay` (ours, from x-sdk-description), resource default, common default. */
  field(resource: string, typePath: string, wireName: string, overlay?: string): string | undefined;
  /** Every (resource, typePath, field) asked for, for coverage reports. */
  readonly asked: { resource: string; typePath: string; wireName: string; found: boolean }[];
}

export function loadDescriptions(dir: string = DESCRIPTIONS_DIR): Descriptions {
  const files = new Map<string, DescriptionFile>();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .sort()) {
      files.set(
        name.replace(/\.yaml$/, ''),
        (parseYaml(readFileSync(join(dir, name), 'utf8')) ?? {}) as DescriptionFile,
      );
    }
  }
  const operations = new Map<string, OperationText>();
  const types = new Map<string, Record<string, string>>();
  for (const file of files.values()) {
    for (const [id, text] of Object.entries(file.operations ?? {})) operations.set(id, text);
    for (const [path, fields] of Object.entries(file.types ?? {})) types.set(path, { ...types.get(path), ...fields });
  }
  const common = files.get('_common')?.fields ?? {};
  const asked: Descriptions['asked'] = [];
  const entries: DescriptionEntry[] = [];
  for (const [file, content] of files) {
    for (const [id, text] of Object.entries(content.operations ?? {})) {
      for (const value of [text.summary, text.description, ...Object.values(text.params ?? {})]) {
        if (typeof value === 'string') entries.push({ file, kind: 'operation', key: id, value });
      }
    }
    for (const [path, fields] of Object.entries(content.types ?? {})) {
      for (const [field, value] of Object.entries(fields ?? {})) {
        entries.push({ file, kind: 'type', key: `${path}.${field}`, value: String(value ?? '') });
      }
    }
    for (const [field, value] of Object.entries(content.fields ?? {})) {
      entries.push({ file, kind: 'field', key: field, value: String(value ?? '') });
    }
  }
  return {
    asked,
    entries,
    operation: (id) => operations.get(id),
    field(resource, typePath, wireName, overlay) {
      const fileKey = resource.split('.')[0] as string;
      const value =
        types.get(typePath)?.[wireName] ?? overlay ?? files.get(fileKey)?.fields?.[wireName] ?? common[wireName];
      asked.push({ resource, typePath, wireName, found: value !== undefined });
      return value === '' ? undefined : value;
    },
  };
}
