/**
 * What the runtime knows about each operation. The generated operations table
 * (src/generated/operations.ts) is a list of these; resources stay thin and the runtime reads
 * behavior from here.
 */
export interface OperationMeta {
  /** AppFolio operationId. */
  id: string;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** Path template, e.g. `/bills/{billId}`. */
  path: string;
  /** e.g. `bills.attachments` */
  resource: string;
  /** e.g. `create` */
  name: string;
  /** Path parameter wire names, in path order. */
  pathParams?: readonly string[];
  /** Extra rate window: `gl_details` and `jobs` allow at most 5 requests in any 15 seconds. */
  rateClass?: 'gl_details' | 'jobs';
  /** Max in-flight requests for this operation (gl_details: 1). */
  concurrency?: number;
  /** List pagination. Absent on non-list operations. */
  pagination?: { defaultSize?: number; sizeSettable: boolean };
  /** At least one inner group must be fully present. */
  requiredFilters?: readonly (readonly string[])[];
  /** Filters that take several comma-separated values. */
  multiFilters?: readonly string[];
  /** Filter → wire format of a Date value. Unlisted Dates are sent as date-times. */
  dateFilters?: Readonly<Record<string, 'date' | 'date-time'>>;
  /** Request-body field paths (`LineItems[].ServiceFrom`) whose Date values are sent as dates. */
  bodyDateFields?: readonly string[];
  /** Body is multipart/form-data (uploads). */
  multipart?: boolean;
  /** Send an Idempotency-Key. */
  idempotent?: boolean;
  /** Response record paths to strip unless `sensitiveFields: 'include'`. */
  sensitive?: readonly string[];
  /** The response wraps one record as `{ data }`. */
  unwrapData?: boolean;
  /** Returns `202 { JobId }`. */
  async?: boolean;
  /** Present when deprecated: what to use instead. */
  deprecated?: string;
  /** Response type name, for `strictResponses`. */
  responseType?: string;
}
