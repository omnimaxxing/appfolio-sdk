// Globals that doc snippets assume without declaring them. See packages/codegen/src/docs-check.ts.
// A snippet's own import or declaration shadows these. Keep them typed: `any` would hide real mistakes.

type AppFolio = import('appfolio-sdk').AppFolio;
declare const AppFolio: typeof import('appfolio-sdk').AppFolio;
declare const appfolio: AppFolio;
declare const practice: AppFolio;

interface Invoice {
  id: string;
  number: string;
  vendorId: string;
  propertyId: string;
  date: Date | string;
  dueDate: string;
  total: string;
  lines: { glAccountId: string; amount: string; description: string }[];
}
interface Db {
  vendors: unknown[];
  getCursor(name: string): Promise<string | null | undefined>;
  setCursor(name: string, value: string): Promise<void>;
  upsertVendor(vendor: import('appfolio-sdk').Vendor): Promise<void>;
  upsertBill(bill: import('appfolio-sdk').Bill): Promise<void>;
  insertProperties(properties: import('appfolio-sdk').Property[]): Promise<void>;
  insertGlRow(row: import('appfolio-sdk').GlDetail): Promise<void>;
  saveJobId(id: string): Promise<void>;
  seenWebhook(deliveryId: string): Promise<boolean>;
  markWebhookSeen(deliveryId: string): Promise<void>;
}
declare const db: Db;
declare const invoice: Invoice;
declare const body: import('appfolio-sdk').BillCreateParams;
declare const rows: import('appfolio-sdk').ChargeBulkCreateAsyncParams['data'];
declare const charges: { id: string; occupancyId: string; glAccountId: string; amount: string; date: string }[];
declare const vendorId: string;
declare const VendorId: string;
declare const PropertyId: string;
declare const GlAccountId: string;
declare const invoiceNumber: string;
declare const storedJobId: string;
declare const jobId: string;
declare const previousCursor: string | undefined;
declare const pdfBytes: Uint8Array;
declare function upsert(record: unknown): Promise<void>;
declare function saveCursor(cursor: string): Promise<void>;
declare function saveJobId(id: string): Promise<void>;
declare function quarters(from: string, to: string): Iterable<[string, string]>;
declare function syncVendors(appfolio: AppFolio, db: Db): Promise<number>;

// Testing recipe: snippets continue from the first block.
declare const createMockAppFolio: typeof import('appfolio-sdk/testing').createMockAppFolio;
declare const mock: import('appfolio-sdk/testing').MockAppFolio;
declare const event: import('appfolio-sdk').AnyWebhookEvent;
declare const job: import('appfolio-sdk').Job;
declare const vi: typeof import('vitest').vi;

// Framework modules the SDK doesn't depend on.
declare module 'server-only' {}
declare namespace JSX {
  interface IntrinsicElements {
    [element: string]: Record<string, unknown>;
  }
  // biome-ignore lint/suspicious/noEmptyInterface: JSX.Element is opaque here.
  interface Element {}
}
