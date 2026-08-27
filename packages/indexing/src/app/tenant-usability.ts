// Tenant-usability guard shared by all four ingest use cases (app/).
//
// JUDGMENT CALL (see final report): docs/plans/plan-phase-2.md's "TenantResolver"
// section says the port is "Consumed only inside adapters/postgres/, never in
// domain/app/" — but this stage's task brief is explicit and more specific:
// indexing/app must check tenant usability itself, BEFORE ever calling
// DocumentStore, because "indexing/app is the layer that knows tenantID's
// meaning"; the Postgres adapter's own resolve-then-acquire is a second,
// defense-in-depth check, not a replacement for this one. Followed the task
// brief (the more specific, more recent instruction for this exact slice)
// over the plan's general prose; flagged as a seam issue in the handoff report
// rather than silently resolved.

import type { TenantResolver } from "@knowhow/tenancy";

/** Thrown by every ingest use case when `TenantResolver.resolve` returns
 * `{ ok: false }` — a failed remote call the connector runtime (or ops
 * tooling, for reindexDocument) is expected to handle, not a partial write
 * (architecture rule 12). Safe to retry once the tenant becomes usable again. */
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
 * Every ingest use case calls this before any other work (including before
 * calling `DocumentStore`). */
export async function assertTenantUsable(tenantResolver: TenantResolver, tenantID: string, action: string): Promise<void> {
  const resolution = await tenantResolver.resolve(tenantID);
  if (!resolution.ok) {
    throw new TenantUnusableError(tenantID, resolution.reason, action);
  }
}
