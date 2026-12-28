// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches tenancy/ only through
// these names, never by deep-importing a file under domain/ or adapters/.

export type { TenantResolver, TenantResolution } from "./domain/tenant-resolver.js";

export { PgTenantResolver } from "./adapters/postgres/pg-tenant-resolver.js";
export type { PgClient, PgConnectable } from "./adapters/postgres/pg-client.js";

export {
  TENANT_ISOLATION_POLICY_NAME,
  tenantIsolationRlsDdl,
  SET_LOCAL_TENANT_ID_SQL,
  SET_LOCAL_SUBJECT_SQL,
} from "./adapters/postgres/rls-template.js";

// Additive management use case (docs/plans/plan-phase-4.md "Additive
// management use cases") — creates a real tenancy.tenant row through
// tenancy/'s own public surface, so consumers (the M2 E2E) never need raw SQL
// against this module's internals (rule-testing rule 8). Additive to the
// already-frozen TenantResolver port above — a new port/class, not a
// signature change.
export type {
  ProvisionedTenant,
  ProvisionTenantInput,
  ProvisionTenantResult,
  TenantProvisioner,
} from "./domain/tenant-provisioner.js";
export { PgTenantProvisioner } from "./adapters/postgres/pg-tenant-provisioner.js";
export { ProvisionTenant, type ProvisionTenantDeps } from "./app/provision-tenant.js";

// Additive port (docs/specs/spec-tenancy.md "A UI or API for tenant CRUD"
// Non-goals section, Decision log #8) — batch-listing for the licensing
// reconciliation job. Additive to the already-frozen ports above — a new
// port/class, not a signature change.
export type { TenantLister, TenantSummary } from "./domain/tenant-lister.js";
export { PgTenantLister } from "./adapters/postgres/pg-tenant-lister.js";
