// Additive port (docs/specs/spec-tenancy.md "A UI or API for tenant CRUD"
// Non-goals section, Decision log #8 — already an APPLIED amendment). A NEW
// port, sibling to `TenantResolver`/`TenantProvisioner` in this same domain
// package — not a signature change to either already-frozen port
// (architecture.md "Designing for extraction": widen by adding a new port,
// never by leaking a special case into an existing one).
//
// Sole intended consumer is a reconciliation job outside this module
// (spec-licensing.md's weekly self-host phone-home / grace-period sweep);
// this table carries no RLS and this port applies no dbTarget routing
// (spec-tenancy.md: "this table carries none" / "no dbTarget routing — the
// reconciliation job runs against the default pool only") — deliberately
// plainer than `TenantResolver`, not an oversight.

/** Plain DTO in/out (architecture rule 10) — no framework/DB type crosses this port. */
export interface TenantSummary {
  id: string;
  createdAt: Date;
}

/**
 * Driven port (architecture rule 3 — owned by domain, implemented by
 * adapters/postgres) for bulk-listing tenants by age. A distinct, narrow
 * door from `TenantResolver`/`TenantProvisioner` (architecture rule 14 —
 * several narrow ports, one per real consumer relationship): those two
 * exist for per-request tenant usability/creation, this one exists for a
 * batch sweep over the whole registry.
 */
export interface TenantLister {
  listCreatedBefore(cutoff: Date): Promise<TenantSummary[]>;
}
