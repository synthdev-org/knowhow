// docs/specs/spec-sso.md "Position and dependencies" domain-model tree /
// docs/plans/plan-sso-delivery.md Phase 1 (R2) — the ONE path that ever
// mints an `accounts.session` row. Factored out of the duplicated
// token-generate/hash/`sessionStore.insert` block that used to live
// separately in `login.ts` and `accept-invitation.ts`, so every
// `AuthenticationMethod` (password today, oidc from Phase 4) terminates in
// exactly one session-issuing implementation (spec-sso.md Design Principle
// 2 — "every method terminates in the same session").
//
// Deliberately an internal `app/` helper, NOT a use case and NOT exported
// from this module's barrel (`index.ts`) — matches this file's own listing
// in spec-sso.md's domain-model tree ("session-issuer.ts (internal helper,
// not a use case)"). Only `login.ts`/`accept-invitation.ts` (and, from
// Phase 4, `complete-oidc-login.ts`) import it directly.

import { isPublicMailDomain } from "../domain/email-domain.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { User } from "../domain/user.js";

export interface MintSessionDeps {
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
}

export interface MintSessionResult {
  /** Raw bearer token — returned to the caller once, never stored in this form. */
  token: string;
  session: Session;
}

/**
 * Generates a fresh opaque session token, hashes it at rest, and inserts the
 * `accounts.session` row for `user` — identical behavior to `Login`'s and
 * `AcceptInvitation`'s pre-Phase-1 inline blocks (same token generator, same
 * `hashOpaqueToken`, same `clock.now() + sessionTtlMs` expiry math).
 */
export async function mintSession(user: User, deps: MintSessionDeps): Promise<MintSessionResult> {
  const token = deps.secureTokenGenerator.next();
  const tokenHash = hashOpaqueToken(token);
  const expiresAt = new Date(deps.clock.now().getTime() + deps.sessionTtlMs).toISOString();

  const session = await deps.sessionStore.insert({
    userId: user.id,
    tenantId: user.tenantId,
    tokenHash,
    expiresAt,
  });

  return { token, session };
}

/** R12: the tenant only allows SSO, so no password flow may mint a session. A
 *  public-domain row is ignored at SSO start too, so enforcing it would lock
 *  the tenant out. */
export async function isSsoEnforced(repository: Pick<OidcConfigRepository, "findByTenantId">, tenantId: string): Promise<boolean> {
  const config = await repository.findByTenantId(tenantId);
  return !!config && config.status === "active" && config.ssoEnforced && !isPublicMailDomain(config.allowedEmailDomain);
}

/** Plan-first-run.md Q1: SSO is "configured" when the tenant's OIDC config is
 *  `active`, enforced or not (a public-domain row is ignored, as above). The
 *  invite link then admits nobody with a password. */
export async function isSsoConfigured(repository: Pick<OidcConfigRepository, "findByTenantId">, tenantId: string): Promise<boolean> {
  const config = await repository.findByTenantId(tenantId);
  return !!config && config.status === "active" && !isPublicMailDomain(config.allowedEmailDomain);
}
