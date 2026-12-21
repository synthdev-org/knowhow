// Additive freeze-#1 port (docs/plans/plan-phase-4.md "Additive management
// use cases"; canonical register: docs/plans/plan-seams.md). A NEW port,
// sibling to `TenantResolver` in this same domain package — not a signature
// change to the already-frozen `TenantResolver` (architecture.md "Designing
// for extraction": widen by adding a new port, never by leaking a special
// case into an existing one).
//
// Exists specifically so the M2 system E2E (apps/server) can seed a real
// `tenancy.tenant` row through tenancy/'s own public surface rather than raw
// SQL against another module's schema (rule-testing rule 8 — E2E tests only
// exercise public entry points).

/** Plain DTO in (architecture rule 10) — no framework/DB type crosses this port. */
export interface ProvisionTenantInput {
  /** Stable slug used by request-time resolution (subdomain/path/token mapping). */
  key: string;
  name: string;
}

/** Plain DTO out — mirrors `tenancy.tenant`'s shape, never the raw row/ORM entity. */
export interface ProvisionedTenant {
  id: string;
  key: string;
  name: string;
  status: "active" | "suspended" | "offboarding";
}

/**
 * Plain DTO out for `provision` — the tenant plus whether THIS call created
 * it. `created` is an observation about the operation, not a column of
 * `tenancy.tenant`, which is why it lives beside the tenant rather than
 * inside `ProvisionedTenant`.
 */
export interface ProvisionTenantResult {
  tenant: ProvisionedTenant;
  created: boolean;
}

/**
 * Driven port (architecture rule 3 — owned by domain, implemented by
 * adapters/postgres) for creating a new tenant. A distinct, narrow door from
 * `TenantResolver` (architecture rule 14 — several narrow ports, one per real
 * consumer relationship) since provisioning and resolving are different
 * consumer needs, even though both read/write the same table.
 *
 * **Idempotency contract (architecture rule 12 — port mutations must be safe
 * to retry): `provision` is idempotent on `key`.** A call with an existing
 * `key` returns the existing row unchanged rather than erroring — never a
 * duplicate row, never a mutated `name` or `status` on the pre-existing
 * tenant.
 *
 * **Creation-observability contract (security amendment to spec-accounts.md
 * "Registration and the two-module write"): `provision` reports whether THIS
 * call created the tenant.** Under concurrency, exactly one caller racing on
 * the same `key` observes `created: true`; every other caller (concurrent or
 * later) observes `created: false` with the established row. Callers for whom
 * "the tenant already existed" is a conflict — e.g. `accounts/`'s
 * `RegisterAccount`, where a pre-existing tenant means the company key is
 * taken and registration must be rejected, never granted admin access to the
 * established tenant's data — MUST enforce on this flag rather than on any
 * separate read-then-write check of their own.
 */
export interface TenantProvisioner {
  provision(input: ProvisionTenantInput): Promise<ProvisionTenantResult>;

  /**
   * One-organisation-per-install claim (docs/plans/plan-first-run.md Phase 1,
   * Q3). Atomic under a lock owned by this module: no tenant yet -> create it
   * from `input`; exactly one -> return it and IGNORE `input` (the claim
   * adopts it, indexed data and all); several -> `null` (an operator must
   * fix it). Concurrent callers therefore all get the same tenant and never
   * leave an orphan. Idempotent: safe to retry.
   */
  provisionSoleTenant(input: ProvisionTenantInput): Promise<ProvisionedTenant | null>;
}
