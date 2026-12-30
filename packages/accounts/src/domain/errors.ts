// Typed domain errors (architecture rule 12 — port/use-case failures are
// handled explicitly, never as raw/opaque errors). Plain `extends Error`
// classes with a fixed `name` so callers/tests can discriminate via
// `instanceof` OR via `.name` (mirrors packages/indexing/src/domain/errors.ts
// and packages/mcp-server/src/domain/errors.ts's pattern).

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

/**
 * `RemoveMember` when the member was suspended but purging their private agent notes did not complete
 * (spec-shared-memory.md R15). Idempotent: repeating the removal finishes the purge.
 */
export class MemberNotePurgeFailedError extends Error {
  constructor(readonly userId: string) {
    super(`Member ${userId} was suspended but their private notes could not be purged; repeat the removal to retry`);
    this.name = "MemberNotePurgeFailedError";
  }
}

/** The purge queued some deletes but stopped early (inbox guard or a push failure); `requested` is what this run queued. A retry finishes. */
export class MemberNotePurgeIncompleteError extends Error {
  constructor(readonly requested: number) {
    super("member note purge incomplete");
    this.name = "MemberNotePurgeIncompleteError";
  }
}

/**
 * `CreateInviteLink` when the SSO plugin could not answer whether another organisation claims the domain
 * (down or timed out). Fail-closed: the link is refused, but this is an outage, not a claim.
 */
export class SsoUnavailableError extends Error {
  constructor() {
    super("Single sign-on is temporarily unavailable");
    this.name = "SsoUnavailableError";
  }
}

/** A group id that does not exist in the caller's tenant (same answer for absent and foreign ids: no existence oracle). */
export class GroupNotFoundError extends Error {
  constructor() {
    super("Group not found");
    this.name = "GroupNotFoundError";
  }
}

/** A group write that conflicts with current state (plan-memory-groups.md D1/D2.4/D9). `reason` is a closed enum. */
export type GroupConflictReason = "name_taken" | "member_cap" | "user_not_active" | "directory_readonly";
export class GroupConflictError extends Error {
  constructor(readonly reason: GroupConflictReason) {
    super(`Group conflict: ${reason}`);
    this.name = "GroupConflictError";
  }
}
