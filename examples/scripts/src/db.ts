/** A stand-in for your own database, so the examples type-check. */
export interface Db {
  getCursor(name: string): Promise<string | null>;
  setCursor(name: string, value: string): Promise<void>;
  upsertVendor(vendor: unknown): Promise<void>;
  saveJobId(id: string): Promise<void>;
}

export const memoryDb = (): Db & { cursors: Map<string, string>; vendors: unknown[]; jobIds: string[] } => {
  const cursors = new Map<string, string>();
  const vendors: unknown[] = [];
  const jobIds: string[] = [];
  return {
    cursors,
    vendors,
    jobIds,
    getCursor: async (name) => cursors.get(name) ?? null,
    setCursor: async (name, value) => {
      cursors.set(name, value);
    },
    upsertVendor: async (vendor) => {
      vendors.push(vendor);
    },
    saveJobId: async (id) => {
      jobIds.push(id);
    },
  };
};
