// accounts/app's invite-acceptance use case (spec-accounts.md Decision log
// #12 — this is where the accounts.user row is actually created, not at
// invite time; a user row requires a chosen password). The invitation stays
// 'pending' unless user creation succeeds — a step-2 EmailAlreadyInUseError
// must not leave the invitation falsely marked accepted.
//
// docs/plans/plan-sso-delivery.md Phase 1 (R2): session issuance delegates
// to the shared `mintSession` helper (`session-issuer.ts`), the same path
// `Login` now uses — factoring out the token-generate/hash/
// `sessionStore.insert` block this file used to duplicate inline.

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";
import { mintSession } from "./session-issuer.js";

export interface AcceptInvitationDeps {
  invitationRepository: InvitationRepository;
  userRepository: UserRepository;
  sessionStore: SessionStore;
  passwordHasher: PasswordHasher;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
}

export interface AcceptInvitationInput {
  token: string;
  password: string;
}

export type AcceptInvitationResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "invalid_or_expired_token" };

const INVALID_OR_EXPIRED: AcceptInvitationResult = { ok: false, reason: "invalid_or_expired_token" };

export class AcceptInvitation {
  constructor(private readonly deps: AcceptInvitationDeps) {}

  /**
   * May throw {@link ValidationError} (module-wide password policy, before
   * any port is touched — the same floor RegisterAccount enforces, so an
   * invitee cannot end up with a weaker password than a registrant) or
   * {@link EmailAlreadyInUseError} — propagated from `userRepository.insert`.
   */
  async execute(input: AcceptInvitationInput): Promise<AcceptInvitationResult> {
    assertAcceptablePassword("password", input.password);

    const tokenHash = hashOpaqueToken(input.token);
    const invitation = await this.deps.invitationRepository.findByTokenHash(tokenHash);

    if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) < this.deps.clock.now()) {
      return INVALID_OR_EXPIRED;
    }

    const passwordHash = await this.deps.passwordHasher.hash(input.password);

    // Propagates EmailAlreadyInUseError if the adapter detects a
    // unique-violation — the invitation stays 'pending' in that case, do NOT
    // mark it accepted before this line succeeds.
    const user = await this.deps.userRepository.insert({
      tenantId: invitation.tenantId,
      email: invitation.email,
      passwordHash,
      role: invitation.role,
    });

    await this.deps.invitationRepository.updateStatus(invitation.tenantId, invitation.id, "accepted");

    const { token: sessionToken, session } = await mintSession(user, {
      sessionStore: this.deps.sessionStore,
      secureTokenGenerator: this.deps.secureTokenGenerator,
      clock: this.deps.clock,
      sessionTtlMs: this.deps.sessionTtlMs,
    });

    return { ok: true, token: sessionToken, session };
  }
}
