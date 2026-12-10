/**
 * The operations table (src/generated/operations.ts): everything the runtime needs to know about
 * each operation. Resources pass these entries to the transport; behavior lives in the table.
 */
import type { IR, Operation, TypeRef } from '../ir.ts';
import type { OperationTypes } from './types.ts';

/** Field paths (`Applicants[].SocialSecurityNumber`) where `pick(field)` holds. */
export function fieldPaths(
  ref: TypeRef | undefined,
  pick: (f: { sensitive: boolean; type: TypeRef }) => boolean,
  prefix = '',
): string[] {
  if (!ref) return [];
  switch (ref.kind) {
    case 'object':
      return ref.fields.flatMap((field) => {
        const path = prefix ? `${prefix}.${field.wireName}` : field.wireName;
        return [...(pick(field) ? [path] : []), ...fieldPaths(field.type, pick, path)];
      });
    case 'array':
      return fieldPaths(ref.items, pick, `${prefix}[]`);
    case 'union':
      return [...new Set(ref.members.flatMap((member) => fieldPaths(member, pick, prefix)))];
    default:
      return [];
  }
}

const isDateOnly = (type: TypeRef): boolean =>
  (type.kind === 'primitive' && type.format === 'date') || (type.kind === 'array' && isDateOnly(type.items));

export function operationMeta(op: Operation, types: OperationTypes | undefined): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: op.id,
    method: op.method.toUpperCase(),
    path: op.path,
    resource: op.resource,
    name: op.methodName,
  };
  if (op.pathParams.length) meta.pathParams = op.pathParams.map((p) => p.wireName);
  if (op.rateClass !== 'standard') meta.rateClass = op.rateClass;
  if (op.concurrency !== undefined) meta.concurrency = op.concurrency;
  if (op.pagination && op.pagination !== 'none') {
    meta.pagination = {
      ...(op.pagination.defaultSize === undefined ? {} : { defaultSize: op.pagination.defaultSize }),
      sizeSettable: op.pagination.sizeSettable,
    };
  }
  if (op.requiredFilterGroups.length) meta.requiredFilters = op.requiredFilterGroups;
  const multi = op.filters.filter((f) => f.multi).map((f) => f.wireName);
  if (multi.length) meta.multiFilters = multi;
  const dateFilters = Object.fromEntries(op.filters.filter((f) => isDateOnly(f.type)).map((f) => [f.wireName, 'date']));
  if (Object.keys(dateFilters).length) meta.dateFilters = dateFilters;
  if (op.requestBody) {
    const dates = fieldPaths(op.requestBody.type, (f) => isDateOnly(f.type));
    if (dates.length) meta.bodyDateFields = dates;
    if (op.requestBody.contentType === 'multipart/form-data') meta.multipart = true;
  }
  if (op.idempotent) meta.idempotent = true;
  const sensitive = fieldPaths(op.response.type, (f) => f.sensitive);
  if (sensitive.length) meta.sensitive = sensitive;
  if (op.responseShape === 'data') meta.unwrapData = true;
  if (op.asyncJob) meta.async = true;
  if (op.deprecated) {
    meta.deprecated = op.replacement ? `Use appfolio.${op.replacement}() instead.` : "See AppFolio's changelog.";
  }
  if (types?.response && !op.asyncJob) meta.responseType = types.response;
  return meta;
}

export function renderOperationsModule(ir: IR, roles: Map<Operation, OperationTypes>, header: string): string {
  const entries = ir.operations
    .map((op) => `  ${JSON.stringify(op.id)}: ${JSON.stringify(operationMeta(op, roles.get(op)))},`)
    .join('\n');
  return `${header}
import type { OperationMeta } from '../core/operation.ts';

/** Every AppFolio operation, keyed by operationId. The runtime reads behavior from here. */
export const operations = {
${entries}
} as const satisfies Record<string, OperationMeta>;
`;
}
