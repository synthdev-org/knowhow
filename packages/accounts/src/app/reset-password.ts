// accounts/app's password-reset-completion use case (spec-accounts.md
// "Invitations, login, password reset..." — rejects used/expired tokens,
// updates the password hash, marks the token used, and revokes the user's
// open sessions, design principle 4: revocability is the point of
// server-side sessions).

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { PasswordResetRepository } from "../domain/password-reset-repository.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface ResetPasswordDeps {
  passwordResetRepository: PasswordResetRepository;
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  sessionStore: SessionStore;
  clock: Clock;
}

export interface ResetPasswordInput {
  token: string;
  newPassword: string;
}

export type ResetPasswordResult = { ok: true } | { ok: false; reason: "invalid_or_expired_token" };

const INVALID_OR_EXPIRED: ResetPasswordResult = { ok: false, reason: "invalid_or_expired_token" };

export class ResetPassword {
  constructor(private readonly deps: ResetPasswordDeps) {}

  /** May throw {@link ValidationError} — the module-wide password policy
   *  (domain/password-policy.ts), enforced before any port is touched so a
   *  resetter cannot end up with a weaker password than a registrant. */
  async execute(input: ResetPasswordInput): Promise<ResetPasswordResult> {
    assertAcceptablePassword("newPassword", input.newPassword);

    const tokenHash = hashOpaqueToken(input.token);
    const reset = await this.deps.passwordResetRepository.findByTokenHash(tokenHash);

    if (!reset || reset.status !== "pending" || new Date(reset.expiresAt) < this.deps.clock.now()) {
      return INVALID_OR_EXPIRED;
    }

    // Defense-in-depth: a suspended (removed) user is locked out everywhere
    // else (Login/ResolveSession both gate on `status !== "active"`), so a
    // reset token they hold — minted before suspension, or held by whoever
    // suspended them — must not let them rewrite their password hash either.
    // Collapses into the same uniform failure as a bad token (never a
    // status-revealing distinct outcome).
    const user = await this.deps.userRepository.findById(reset.tenantId, reset.userId);
    if (!user || user.status !== "active") {
      return INVALID_OR_EXPIRED;
    }

    const passwordHash = await this.deps.passwordHasher.hash(input.newPassword);
    await this.deps.userRepository.updatePasswordHash(reset.tenantId, reset.userId, passwordHash);
    await this.deps.passwordResetRepository.markUsed(reset.tenantId, reset.id);
    await this.deps.sessionStore.revokeAllForUser(reset.tenantId, reset.userId);

    return { ok: true };
  }
}
