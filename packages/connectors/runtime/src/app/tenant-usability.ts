// Tenant-usability guard (docs/plans/plan-phase-3.md "Kernel
// responsibilities" #7 "Tenant gating"; spec-tenancy.md decision 5 —
// "enforced once, at the port"). Mirrors indexing/app's own
// `tenant-usability.ts` pattern (same judgment call, applied here): the
// plan's prose attributes tenant gating to "the runtime's Postgres adapter"
// (a sibling stage's `SyncStateStore` implementation doing resolve-then-
// acquire), but this stage's brief is explicit that `connectors/runtime/app`
// itself depends on a faked `TenantResolver` — so this use-case layer checks
// usability directly too, exactly as `indexing/app`'s `IndexDocument` already
// does before ever touching its own store. This is defense-in-depth, not a
// replacement for the adapter's own check: it also means `SyncContainer`
// never wastes a real connector API call, a page fetch, or a `SyncStateStore`
// write on a tenant that's already known to be suspended/offboarding/absent.

import type { TenantResolver } from "@knowhow/tenancy";

/** Thrown when `TenantResolver.resolve` returns `{ ok: false }`. A failed
 *  remote call the scheduler adapter (`RunDueSyncs`) or an ops caller
 *  (`TriggerFullSync`) is expected to handle explicitly, not a partial write
 *  (architecture rule 12) — safe to retry once the tenant becomes usable
 *  again. */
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
 *  Called before any other work in `SyncContainer.execute` — before the
 *  connector is even looked up in the registry. */
export async function assertTenantUsable(tenantResolver: TenantResolver, tenantID: string, action: string): Promise<void> {
  const resolution = await tenantResolver.resolve(tenantID);
  if (!resolution.ok) {
    throw new TenantUnusableError(tenantID, resolution.reason, action);
  }
}
