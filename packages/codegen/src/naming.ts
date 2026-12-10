/** camelCase / PascalCase / singular helpers for resource and type names. */

export function pascal(text: string): string {
  return text
    .replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^./, (c) => c.toUpperCase());
}

export function camel(text: string): string {
  const p = pascal(text);
  return p.charAt(0).toLowerCase() + p.slice(1);
}

export function singular(word: string): string {
  if (/matrices$/i.test(word)) return word.replace(/matrices$/i, (m) => (m[0] === 'M' ? 'Matrix' : 'matrix'));
  if (/ies$/.test(word)) return word.replace(/ies$/, 'y');
  if (/(ss|us)$/.test(word)) return word;
  if (/s$/.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Base type name for a resource path: every segment singular, PascalCase, joined.
 * `bills` → Bill, `bills.attachments` → BillAttachment,
 * `communityAssociations.violations.attachments` → CommunityAssociationViolationAttachment.
 */
export function typeBaseName(resource: string): string {
  return resource
    .split('.')
    .map((segment) => pascal(singular(segment)))
    .join('');
}

/** `bulkCreateAsync` → BulkCreateAsync, used in `BillBulkCreateAsyncParams`. */
export function methodSuffix(method: string): string {
  return pascal(method);
}

/** Path parameter `{BillId}` / `{billId}` / `{Id}` → a camelCase argument name. */
export function paramName(wireName: string, resourceSegment: string): string {
  if (wireName === 'Id' || wireName === 'id') return `${camel(singular(resourceSegment))}Id`;
  return camel(wireName);
}

/**
 * Exports of the hand-written runtime. A generated type with one of these names would shadow it,
 * so the generator fails instead.
 */
export const RESERVED_TYPE_NAMES = new Set([
  'AppFolio',
  'AppFolioOptions',
  'APIPromise',
  'PagePromise',
  'Page',
  'Job',
  'JobResult',
  'JobStatus',
  'Uploadable',
  'RequestOptions',
  'WebhookEvent',
  'WebhookBatchEvent',
  'WebhookTopic',
  'WebhookEventType',
  'AnyWebhookEvent',
  'WebhookVerifier',
  'Error',
  'AppFolioError',
  'AppFolioConfigError',
  'MissingFilterError',
  'APIError',
  'APIConnectionError',
  'APIConnectionTimeoutError',
  'APIUserAbortError',
  'BadRequestError',
  'AuthenticationError',
  'PermissionDeniedError',
  'NotFoundError',
  'ConflictError',
  'UnprocessableEntityError',
  'IdempotencyKeyReuseError',
  'RateLimitError',
  'InternalServerError',
  'ServiceUnavailableError',
  'DataUnavailableError',
  'IntegrationDisabledError',
  'PaginationLoopError',
  'JobFailedError',
  'JobTimeoutError',
  'JobExpiredError',
  'ResponseValidationError',
  'WebhookVerificationError',
]);
