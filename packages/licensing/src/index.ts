// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches licensing/ only through
// these names, never by deep-importing a file under domain/ app/ adapters/
// directly. Grouped by layer, mirroring packages/accounts/src/index.ts's
// barrel style.

// --- domain/ — entities, value objects (architecture rule 4: plain data
// only, no HTTP/framework/DB/jose types). ---
export type { License } from "./domain/license.js";
export type { LicenseStatus, NotValidReason } from "./domain/license-status.js";
export type { RawEntitlement, LicenseSource } from "./domain/raw-entitlement.js";
export type { Clock } from "./domain/clock.js";

// --- domain/ — driven + driving ports (architecture rule 3: owned by
// domain, implemented by adapters/). ---
export type { LicenseStatusProvider } from "./domain/license-status-provider.js";
export type { LicenseValidator } from "./domain/license-validator.js";
export type { LicenseCheckClient } from "./domain/license-check-client.js";
export type { DeploymentLicenseStore, PersistedDeploymentState } from "./domain/deployment-license-store.js";
export type { TenantLicenseStore, PersistedTenantState } from "./domain/tenant-license-store.js";
export type { TenantEntitlementWriter } from "./domain/tenant-entitlement-writer.js";
export type { TenantStateAuditor } from "./domain/tenant-state-auditor.js";

// --- domain/ — typed errors (architecture rule 12). ---
export { RlsTenantMismatchError } from "./domain/errors.js";

// --- domain/ — pure functions (see docs/plans/plan-deliver-licensing.md
// §8.2b: standalone domain/-level functions, composed by RefreshLicenseState
// and LicenseStatusProviderImpl, not folded into either as private methods —
// deliberate, so each is independently unit-testable). ---
export { deriveLicenseStatus, WARNING_WINDOW_MS } from "./domain/derive-license-status.js";
export { decideLicenseGateOutcome, type LicenseGateOutcome } from "./domain/decide-license-gate.js";
export { computeIntegrityTag, verifyIntegrityTag, type IntegrityTagInput } from "./domain/integrity-tag.js";
export { effectiveNow } from "./domain/effective-now.js";
export { assertTenantContext } from "./domain/tenant-context.js";

// --- adapters/ (top-level) — SYSTEM_CLOCK, the one production Clock instance. ---
export { SYSTEM_CLOCK } from "./adapters/system-clock.js";

// --- adapters/jwt/ — Decision 1's self-hosted offline verifier (Ed25519 via node:crypto/jose). ---
export { JwtLicenseValidator, type JwtLicenseValidatorKeys } from "./adapters/jwt/jwt-license-validator.js";

// --- adapters/http/ — LicenseCheckClient implementation (weekly
// phone-home; spec-licensing.md Decision 2). ---
export { HttpLicenseCheckClient } from "./adapters/http/http-license-check-client.js";

// --- adapters/postgres/ — self-hosted deployment-wide state store, and the
// managed-mode tenant-scoped store + cross-tenant reconciliation auditor.
// PgClient (query-only) and PgPool/PgPoolClient (connect/release,
// transactional — needed for SET LOCAL app.tenant_id) are deliberately two
// different minimal shapes for two different needs, not a duplication to
// collapse: the deployment store never needs a transaction, the tenant
// store always does. ---
export { PostgresDeploymentLicenseStore } from "./adapters/postgres/postgres-deployment-license-store.js";
export type { PgClient } from "./adapters/postgres/pg-client.js";
export { PostgresTenantLicenseStore } from "./adapters/postgres/postgres-tenant-license-store.js";
export type { PgPool, PgPoolClient } from "./adapters/postgres/pg-pool.js";
export { PostgresTenantStateAuditor } from "./adapters/postgres/postgres-tenant-state-auditor.js";

// --- app/ — the self-hosted state machine, the one shared
// LicenseStatusProvider impl, managed mode's LicenseSource, and the
// TenantEntitlementWriter implementation. ---
export { RefreshLicenseState, type RefreshLicenseStateDeps, type LicenseStateTransition } from "./app/refresh-license-state.js";
export { SelfHostedTokenSource } from "./app/self-hosted-token-source.js";
export { LicenseStatusProviderImpl, type LicenseStatusProviderImplDeps } from "./app/license-status-provider-impl.js";
export { ManagedTenantSource } from "./app/managed-tenant-source.js";
export { TenantEntitlementWriterImpl, type TenantEntitlementWriteAction } from "./app/tenant-entitlement-writer-impl.js";
