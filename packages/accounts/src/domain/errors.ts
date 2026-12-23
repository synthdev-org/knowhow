// Typed domain errors (architecture rule 12 — port/use-case failures are
// handled explicitly, never as raw/opaque errors). Plain `extends Error`
// classes with a fixed `name` so callers/tests can discriminate via
// `instanceof` OR via `.name` (mirrors packages/indexing/src/domain/errors.ts
// and packages/mcp-server/src/domain/errors.ts's pattern).

import type { OidcDiscoveryFailureReason } from "./oidc-client.js";

/**
 * `RegisterAccount` when the company key already belongs to an established
 * tenant — i.e. this call's `provision` reported `created: false`
 * (spec-accounts.md "Registration and the two-module write", security-amended:
 * a pre-existing tenant is a conflict even with zero active users, never a
 * claimable dormant tenant). Carries the caller-supplied company key, never
 * the established tenant's id — a rejected stranger learns nothing about the
 * tenant they failed to claim.
 */
export class AlreadyRegisteredError extends Error {
  constructor(companyKey: string) {
    super(`Company key "${companyKey}" is already registered`);
    this.name = "AlreadyRegisteredError";
  }
}

/**
 * `RegisterAccount` when the install already has a user — "claimed"
 * (docs/plans/plan-first-run.md Phase 1; spec-accounts.md first-run
 * amendment). Registration is a one-time claim, never open signup.
 */
export class InstallClaimedError extends Error {
  /** `race`: another claimant won under the lock, after the cheap pre-check passed. */
  constructor(readonly stage: "precheck" | "race" = "precheck") {
    super("This install has already been claimed");
    this.name = "InstallClaimedError";
  }
}

/**
 * `RegisterAccount` when the claim cannot proceed because tenancy is in a
 * state only an operator can fix: several tenants, or a sole tenant that is
 * not `active` (plan-first-run.md Q3).
 */
export class InstallUnavailableError extends Error {
  constructor(readonly reason: "several_tenants" | "tenant_not_active") {
    super(`This install cannot be claimed: ${reason}`);
    this.name = "InstallUnavailableError";
  }
}

/**
 * `RegisterAccount` or `AcceptInvitation` when the email belongs to a
 * different tenant (spec-accounts.md "Invitations, login, password reset" —
 * `accounts.user.email` is globally unique across all tenants, one tenant
 * per user, Decision log #2).
 */
export class EmailAlreadyInUseError extends Error {
  constructor(email: string) {
    super(`Email ${email} is already registered under a different tenant`);
    this.name = "EmailAlreadyInUseError";
  }
}

/**
 * A use-case input that fails minimal domain validation (e.g.
 * `RegisterAccount` with an empty companyKey, a malformed email, or a
 * too-short password) — rejected before any port is touched. Carries the
 * offending field name so a transport layer can map it to a form error.
 */
export class ValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`Invalid ${field}: ${message}`);
    this.name = "ValidationError";
  }
}

/**
 * A CASL ability check failure (spec-accounts.md "Authorization model
 * (CASL)" — thrown by `assertCan` before any repository is touched).
 */
export class ForbiddenError extends Error {
  constructor(
    readonly action: string,
    readonly subject: string,
  ) {
    super(`Forbidden: cannot "${action}" on "${subject}"`);
    this.name = "ForbiddenError";
  }
}

/**
 * `ChangeRole`/`RemoveMember` when the target is the tenant's only admin
 * (spec-accounts.md "The 'last admin' invariant" — a hard error, not silent
 * auto-promotion, Decision log #7).
 */
export class LastAdminError extends Error {
  constructor(tenantId: string) {
    super(`Tenant ${tenantId} has only one admin — cannot demote or remove them`);
    this.name = "LastAdminError";
  }
}

/**
 * `ConfigureOidc` when the tenant already has an OIDC configuration row
 * (spec-sso.md R3 — `accounts.oidc_config.tenant_id` is `UNIQUE`; "update the
 * existing one instead"). The ADAPTER (`pg-oidc-config-repository.ts`)
 * detects the raw Postgres unique-violation and throws this typed error.
 */
export class OidcConfigAlreadyExistsError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} already has an OIDC configuration — update the existing one instead of creating a new one`);
    this.name = "OidcConfigAlreadyExistsError";
  }
}

/**
 * `ConfigureOidc`/`UpdateOidcConfig` when another tenant's active config
 * already claims the allowed email domain.
 */
export class OidcDomainTakenError extends Error {
  constructor(readonly domain: string) {
    super(`Email domain "${domain}" is already claimed by an active OIDC configuration`);
    this.name = "OidcDomainTakenError";
  }
}

/**
 * `UpdateOidcConfig`/`DisableOidc` when the tenant has no OIDC configuration
 * row yet — both operate on the tenant's single existing row and never
 * create one (spec-sso.md R3 — that is `ConfigureOidc`'s job).
 */
export class OidcConfigNotFoundError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} has no OIDC configuration to update or disable`);
    this.name = "OidcConfigNotFoundError";
  }
}

/**
 * `ConfigureOidc`/`UpdateOidcConfig` when `OidcClient.discover(issuer)`
 * returns a typed failure (spec-sso.md R4 — "an unreachable or malformed
 * issuer is rejected with a typed error, never silently saved"). Carries the
 * same `reason` the `knowhow.accounts.sso.oidc_discovery.failures{reason}`
 * counter is labeled with, so a transport layer can surface a specific cause
 * without re-deriving it.
 */
export class OidcDiscoveryError extends Error {
  constructor(
    readonly issuer: string,
    readonly reason: OidcDiscoveryFailureReason,
  ) {
    super(`OIDC discovery failed for issuer "${issuer}": ${reason}`);
    this.name = "OidcDiscoveryError";
  }
}

/**
 * `UpdateOidcConfig` when an attempt to set `ssoEnforced: true` arrives
 * before that tenant has ANY successful `CompleteOidcLogin` on record
 * (spec-sso.md R11 — "don't let an admin action strand the tenant," the same
 * discipline `LastAdminError` already establishes for role changes).
 */
export class SsoEnforcementNotAllowedError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} cannot enable ssoEnforced — no OIDC login has succeeded for this tenant yet`);
    this.name = "SsoEnforcementNotAllowedError";
  }
}

/**
 * `RemoveMember` when the member was suspended but revoking their agent keys
 * failed (spec-agent-notes.md R9a). The operation is idempotent, so repeating
 * the removal is the remedy; key expiry is the backstop.
 */
export class AgentKeyRevokeAllFailedError extends Error {
  constructor(readonly userId: string) {
    super(`Member ${userId} was suspended but their agent keys could not be revoked; repeat the removal to retry`);
    this.name = "AgentKeyRevokeAllFailedError";
  }
}
