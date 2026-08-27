// NEW PORT, not named by spec-licensing.md's own Ports section — a plan-level
// implementation-shape call (docs/plans/plan-deliver-licensing.md §8.7: "
// licensing/'s own port is extended with a narrow existence-check method...
// since this job runs outside any tenant's RLS context by design: it must
// see across all tenants").
//
// Consumed by exactly one caller: the composition-root-adjacent
// `TenantEntitlementReconciliation` job (apps/server), which cross-checks
// `tenancy/`'s `TenantLister.listCreatedBefore` output against this port to
// find `tenancy.tenant` rows with no matching `licensing.tenant_state` row
// (spec-licensing.md Decision 4's `licensing_tenant_state_missing_total`
// metric). Deliberately NOT the same method as `TenantLicenseStore.read` —
// that method requires a per-tenant RLS session context this cross-tenant
// job never has by design; `PostgresTenantStateAuditor` (adapters/postgres/)
// implements this via a SECURITY DEFINER function, the same pattern
// identity/'s `resolve_api_key` already establishes for a read that must
// legitimately see across tenants.

export interface TenantStateAuditor {
  /** Returns the subset of `tenantIds` that DO have a `licensing.tenant_state` row. */
  listTenantIdsWithState(tenantIds: readonly string[]): Promise<ReadonlySet<string>>;
}
