// Typed domain errors (architecture rule 12 — port/use-case failures are
// handled explicitly, never as raw/opaque errors). Plain `extends Error`
// classes with a fixed `name` so callers/tests can discriminate via
// `instanceof` OR via `.name` (mirrors packages/indexing/src/domain/errors.ts
// and packages/mcp-server/src/domain/errors.ts's pattern).

/**
 * Moved here from the now-deleted `domain/oidc-client.js` (plan-knowhow-
 * phase-3.md Phase 4 — `OidcClient`/`HttpOidcClient` and the discovery call
 * they backed are gone; discovery is entirely the real `SsoProvider`'s own
 * concern now). Still a genuinely domain-owned enum: it feeds
 * `OidcDiscoveryError` below and is what `ConfigureOidc`/`UpdateOidcConfig`
 * narrow `SsoConfigResult`'s own `detail` string against on a
 * `"discovery_failed"` outcome (`@knowhow/tier1-ports`'s `SsoConfigFailureReason`).
 */
export type OidcDiscoveryFailureReason =
  /** The issuer (or a URL derived from it) failed the SSRF host-allowance
   *  check before any request was made — non-`https`, or resolves to an
   *  RFC1918/loopback/link-local/multicast address in production. */
  | "disallowed_host"
  /** Network error, timeout, non-2xx status, or any 3xx redirect response. */
  | "unreachable"
  /** A 2xx response whose body isn't valid JSON, or is missing one of the
   *  required discovery-document fields. */
  | "invalid_response"
  /** The discovery document's `token_endpoint`/`jwks_uri` are not
   *  same-origin (scheme + host) with the already-validated `issuer`. */
  | "endpoint_mismatch";

const OIDC_DISCOVERY_FAILURE_REASONS: readonly OidcDiscoveryFailureReason[] = [
  "disallowed_host",
  "unreachable",
  "invalid_response",
  "endpoint_mismatch",
];

/**
 * Validates `SsoConfigResult`'s untyped `detail: string` against this union rather than blindly
 * `as`-casting it (code-review finding, fixed 2026-09-10) — `ConfigureOidc`/`UpdateOidcConfig`
 * call this on a `"discovery_failed"` outcome instead of casting `result.detail` directly. A
 * real `SsoProvider` implementation that sets `detail` to a string outside this union (a plugin
 * bug, or a future reason this domain type hasn't been amended to include yet) falls through to
 * the caller's own `"unreachable"` default instead of producing an `OidcDiscoveryError` whose
 * `.reason` matches nothing callers switch on.
 */
export function isOidcDiscoveryFailureReason(value: string | undefined): value is OidcDiscoveryFailureReason {
  return value !== undefined && (OIDC_DISCOVERY_FAILURE_REASONS as readonly string[]).includes(value);
}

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
