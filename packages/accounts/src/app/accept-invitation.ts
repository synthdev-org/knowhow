// accounts/app's invite-acceptance use case (spec-accounts.md Decision log
// #12 — this is where the accounts.user row is actually created, not at
// invite time; a user row requires a chosen password). Claiming the invitation
// and creating the user is one atomic port call.
//
// docs/plans/plan-sso-delivery.md Phase 1 (R2): session issuance delegates
// to the shared `mintSession` helper (`session-issuer.ts`), the same path
// `Login` now uses — factoring out the token-generate/hash/
// `sessionStore.insert` block this file used to duplicate inline.

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import { isSsoEnforced, mintSession } from "./session-issuer.js";

export interface AcceptInvitationDeps {
  invitationRepository: InvitationRepository;
  sessionStore: SessionStore;
  passwordHasher: PasswordHasher;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /** Omit when SSO is off, as for `LoginDeps`. */
  oidcConfigRepository?: Pick<OidcConfigRepository, "findByTenantId">;
}

export interface AcceptInvitationInput {
  token: string;
  password: string;
}

export type AcceptInvitationResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "invalid_or_expired_token" }
  | { ok: false; reason: "sso_required" };

const INVALID_OR_EXPIRED: AcceptInvitationResult = { ok: false, reason: "invalid_or_expired_token" };

export class AcceptInvitation {
  constructor(private readonly deps: AcceptInvitationDeps) {}

  /**
   * May throw {@link ValidationError} (module-wide password policy, before
   * any port is touched — the same floor RegisterAccount enforces, so an
   * invitee cannot end up with a weaker password than a registrant) or
   * {@link EmailAlreadyInUseError} — propagated from `invitationRepository.accept`.
   */
  async execute(input: AcceptInvitationInput): Promise<AcceptInvitationResult> {
    assertAcceptablePassword("password", input.password);

    const tokenHash = hashOpaqueToken(input.token);
    const invitation = await this.deps.invitationRepository.findByTokenHash(tokenHash);

    if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) < this.deps.clock.now()) {
      return INVALID_OR_EXPIRED;
    }

    // Left pending, so the first SSO sign-in provisions with the invited role.
    if (this.deps.oidcConfigRepository && (await isSsoEnforced(this.deps.oidcConfigRepository, invitation.tenantId))) {
      return { ok: false, reason: "sso_required" };
    }

    const passwordHash = await this.deps.passwordHasher.hash(input.password);

    // Re-checks the invitation where it claims it: it may have been revoked or
    // replaced since the read above.
    const user = await this.deps.invitationRepository.accept(invitation, passwordHash);
    if (!user) {
      return INVALID_OR_EXPIRED;
    }

    const { token: sessionToken, session } = await mintSession(user, {
      sessionStore: this.deps.sessionStore,
      secureTokenGenerator: this.deps.secureTokenGenerator,
      clock: this.deps.clock,
      sessionTtlMs: this.deps.sessionTtlMs,
    });

    return { ok: true, token: sessionToken, session };
  }
}
