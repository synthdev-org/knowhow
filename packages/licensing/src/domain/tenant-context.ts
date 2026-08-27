// Pure guard, deliberately split out from `PostgresTenantLicenseStore` so the
// "missing/mismatched session variable throws" behavior is unit-testable at
// the cheapest layer (rule-testing rule 9), with zero I/O and no Postgres
// required. `PostgresTenantLicenseStore.read`/`.write` call this immediately
// after `SET LOCAL app.tenant_id` and reading it back via
// `current_setting('app.tenant_id', true)`, as defense-in-depth against a
// hypothetical set_config no-op, a missed SET LOCAL, or non-transactional
// session reuse under a pooler bug (spec-licensing.md Decision 4's own
// stated concern). `ManagedTenantSource` treats a thrown
// `RlsTenantMismatchError` as a config bug that must always surface —
// never absorbed by its stale-on-error cache.

import { RlsTenantMismatchError } from "./errors.js";

/**
 * Throws `RlsTenantMismatchError` unless `currentSetting` (the value read
 * back from Postgres's `app.tenant_id` session GUC) exactly equals the
 * `tenantId` the caller intended to scope this connection to. A `null`
 * `currentSetting` (the GUC was never set, or `current_setting(..., true)`'s
 * missing_ok fallback fired) always mismatches unless `tenantId` were itself
 * somehow `null`, which the port's `string` typing already precludes.
 */
export function assertTenantContext(currentSetting: string | null, tenantId: string): void {
  if (currentSetting !== tenantId) {
    throw new RlsTenantMismatchError(tenantId, currentSetting);
  }
}
