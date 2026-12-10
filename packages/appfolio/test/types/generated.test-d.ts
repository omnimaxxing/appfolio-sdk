import type {
  Bill,
  BillBulkCreateParams,
  BillListParams,
  GlDetailListParams,
  JobRecord,
  PayableListParams,
  PropertyPhotoCreateParams,
  Tenant,
  Uploadable,
  VendorListParams,
  WorkOrderCreateParams,
} from 'appfolio-sdk';
import { expectTypeOf } from 'vitest';

// Required filters are enforced at compile time.
// @ts-expect-error filters are required for bills
const noFilters: BillListParams = {};
// @ts-expect-error an empty filters object doesn't satisfy `Id` or `LastUpdatedAtFrom`
const emptyFilters: BillListParams = { filters: {} };
const byDate: BillListParams = { filters: { LastUpdatedAtFrom: new Date(), IncludeHidden: true } };
const byIds: BillListParams = { filters: { Id: ['a', 'b'] } };
const byIdString: VendorListParams = { filters: { Id: 'a,b' } };
// exactOptionalPropertyTypes: explicitly passing undefined for an optional filter is fine.
const withUndefined: VendorListParams = {
  filters: { LastUpdatedAtFrom: '1970-01-01T00:00:00Z', IncludeHidden: undefined },
};

// gl_details: DateFrom + DateTo + PropertyId, or DateFrom + DateTo + LastUpdatedOnFrom + LastUpdatedOnTo.
// @ts-expect-error PropertyId (or the LastUpdatedOn pair) is required
const glMissing: GlDetailListParams = { filters: { DateFrom: '2026-01-01', DateTo: '2026-03-31' } };
const glOk: GlDetailListParams = {
  filters: { DateFrom: '2026-01-01', DateTo: '2026-03-31', PropertyId: ['p1', 'p2'], AccountingBasis: 'Accrual' },
};
const glBadBasis: GlDetailListParams = {
  filters: {
    DateFrom: '2026-01-01',
    DateTo: '2026-03-31',
    PropertyId: 'p',
    // @ts-expect-error input enums are closed
    AccountingBasis: 'Modified',
  },
};
// @ts-expect-error gl_details does not accept page[size]
const glPage: GlDetailListParams = { filters: glOk.filters, page: { size: 10 } };
const vendorsPage: VendorListParams = { filters: { LastUpdatedAtFrom: '1970-01-01T00:00:00Z' }, page: { size: 100 } };

// Corrections from overlays: /payables requires CreatedAt.
// @ts-expect-error CreatedAt is required
const payablesMissing: PayableListParams = { filters: {} };

// Bulk bodies must carry data.
// @ts-expect-error data is required
const emptyBulk: BillBulkCreateParams = {};

// Work orders: exactly one of PropertyId / UnitId / OccupancyId / InspectionId / ServiceRequestId.
const woOk: WorkOrderCreateParams = { JobDescription: 'Fix sink', UnitId: 'u1' };
// @ts-expect-error two location keys at once
const woTwo: WorkOrderCreateParams = { JobDescription: 'Fix sink', UnitId: 'u1', PropertyId: 'p1' };
// @ts-expect-error at least one location key
const woNone: WorkOrderCreateParams = { JobDescription: 'Fix sink' };

// Uploads take an Uploadable for the binary `File` part.
expectTypeOf<PropertyPhotoCreateParams['File']>().toEqualTypeOf<Uploadable>();

// Responses: every field optional and nullable (AppFolio returns null for undeclared fields; live 2026-12-09),
// string enums open to values AppFolio adds later.
expectTypeOf<Bill['Id']>().toEqualTypeOf<string | null | undefined>();
// Live corrections (overlay 60): decimal strings where the spec says number; fields the spec lacks.
expectTypeOf<NonNullable<Tenant['CurrentRent']>>().toEqualTypeOf<string>();
expectTypeOf<NonNullable<Bill['Reference']>>().toEqualTypeOf<string>();
expectTypeOf<'finished'>().toExtend<NonNullable<JobRecord['Status']>>();
expectTypeOf<'some-future-status'>().toExtend<NonNullable<JobRecord['Status']>>();

export {
  byDate,
  byIdString,
  byIds,
  emptyBulk,
  emptyFilters,
  glBadBasis,
  glMissing,
  glOk,
  glPage,
  noFilters,
  payablesMissing,
  vendorsPage,
  withUndefined,
  woNone,
  woOk,
  woTwo,
};
