// TenantEntitlementReconciliation — apps/server-owned reconciliation job
// (docs/plans/plan-deliver-licensing.md §8.7; spec-licensing.md Decision 4's
// `licensing_tenant_state_missing_total` metric). Lives in apps/server/ (not
// tenancy/, accounts/, or licensing/) because it is the one place in this
// repo allowed to hold references to more than one module's ports at once —
// the same carve-out apps/server/src/main.ts itself gets from the
// module-boundary dependency-cruiser rules.
//
// Deliberately transport/scheduling/observability-library-free: no
// @opentelemetry/api import, no IntervalScheduler import. The composition
// root wraps `run()` in its own `IntervalScheduler` (mirroring how
// `RunDueSyncs`, a plain callback, is wrapped the same way — see
// packages/connectors/runtime/src/adapters/scheduler/interval-scheduler.ts)
// and turns `onOrphanedTenant` into a real OTel counter increment. Keeping
// both concerns out of this class is what makes it unit-testable without
// Postgres or OTel.

import type { TenantLister, TenantSummary } from "@knowhow/tenancy";
import type { TenantStateAuditor } from "@knowhow/licensing";

export interface TenantEntitlementReconciliationDeps {
  tenantLister: Pick<TenantLister, "listCreatedBefore">;
  tenantStateAuditor: Pick<TenantStateAuditor, "listTenantIdsWithState">;
  clock: { now(): Date };
  /**
   * Called once per orphaned tenant found, so the composition root can
   * increment a real OTel counter (`licensing_tenant_state_missing_total`,
   * labeled by tenant-age bucket per spec-licensing.md Decision 4) without
   * this class importing @opentelemetry/api itself.
   */
  onOrphanedTenant: (tenant: TenantSummary, ageBucket: string) => void;
  /**
   * Minimum age before a tenant with no matching licensing.tenant_state row
   * counts as orphaned. Spec default is 1 hour (spec-licensing.md Decision
   * 4: "a tenancy.tenant row older than one hour with no matching row") —
   * a constructor param, not a hardcoded constant, so the composition root
   * controls it (e.g. for faster feedback in non-prod environments).
   */
  minAgeMs: number;
}

/** Age-bucket boundaries, measured from `tenant.createdAt` to `now`. */
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;

export class TenantEntitlementReconciliation {
  constructor(private readonly deps: TenantEntitlementReconciliationDeps) {}

  async run(): Promise<void> {
    const cutoff = new Date(this.deps.clock.now().getTime() - this.deps.minAgeMs);
    const candidates = await this.deps.tenantLister.listCreatedBefore(cutoff);
    if (candidates.length === 0) return;

    const withState = await this.deps.tenantStateAuditor.listTenantIdsWithState(
      candidates.map((tenant) => tenant.id),
    );

    const now = this.deps.clock.now();
    for (const tenant of candidates) {
      if (!withState.has(tenant.id)) {
        this.deps.onOrphanedTenant(tenant, this.ageBucketFor(tenant, now));
      }
    }
  }

  /**
   * Small, fixed set of buckets for the metric label (unbounded cardinality
   * on a raw age value would be a bad OTel label). Boundaries: [1h, 1d),
   * [1d, 7d), [7d, +inf).
   */
  private ageBucketFor(tenant: TenantSummary, now: Date): string {
    const ageMs = now.getTime() - tenant.createdAt.getTime();
    if (ageMs < ONE_DAY_MS) return "1h-1d";
    if (ageMs < SEVEN_DAYS_MS) return "1d-7d";
    return "7d+";
  }
}
