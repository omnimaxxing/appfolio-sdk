// Minimal stand-in for Convex's generated `convex/_generated/server`.
interface ActionCtx {
  runQuery(reference: unknown, args: Record<string, unknown>): Promise<string | null>;
  runMutation(reference: unknown, args: Record<string, unknown>): Promise<unknown>;
}
export declare function internalAction(definition: {
  args: Record<string, unknown>;
  handler: (ctx: ActionCtx, args: Record<string, unknown>) => Promise<unknown>;
}): unknown;
