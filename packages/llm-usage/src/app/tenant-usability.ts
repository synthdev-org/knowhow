// Tenant-usability guard shared by all four llm-usage use cases (app/).
// Mirrors `packages/indexing/src/app/tenant-usability.ts`'s own
// `assertTenantUsable`/`TenantUnusableError` shape exactly — a SEPARATE,
// module-owned copy rather than an import from indexing/ (architecture
// rule 14: a module's importable surface is exactly its declared exports;
// indexing/app internals aren't part of that surface, and each module owns
// its own errors, same as identity/'s and reconciliation/'s independent
// copies of this identical pattern).
//
// Extracted (code-review finding) from four near-identical hand-rolled
// copies (RecordUsage, GetTotalCost, GetUsageSummary, ListUsageEntries),
// each throwing a plain `Error` with the same
// `cannot ${action}: tenant "${tenantID}" is ${reason}` message — a future
// change to the suspended/offboarding/not_found -> error mapping previously
// needed to be applied four times in lockstep.

import type { TenantResolver } from "@knowhow/tenancy";

/** Thrown by every llm-usage use case when `TenantResolver.resolve` returns
 * `{ ok: false }`. Message format preserved exactly from the four original
 * hand-rolled copies so existing message-matching tests keep passing. */
export class TenantUnusableError extends Error {
  constructor(
    readonly tenantID: string,
    readonly reason: "not_found" | "suspended" | "offboarding",
    action: string,
  ) {
    super(`cannot ${action}: tenant "${tenantID}" is ${reason}`);
    this.name = "TenantUnusableError";
  }
}

/** Resolves `tenantID` and throws `TenantUnusableError` if it isn't usable.
 * Every llm-usage use case calls this before touching `UsageQuery`/
 * `UsageRecorder`. */
export async function assertTenantUsable(tenantResolver: TenantResolver, tenantID: string, action: string): Promise<void> {
  const resolution = await tenantResolver.resolve(tenantID);
  if (!resolution.ok) {
    throw new TenantUnusableError(tenantID, resolution.reason, action);
  }
}
