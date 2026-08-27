// accounts/app's password-reset-request use case (spec-accounts.md
// "Invitations, login, password reset..." — ALWAYS resolves, NEVER signals
// whether the email exists; the same no-account-existence-leak rule as
// Login).

import type { Clock } from "../domain/clock.js";
import type { EmailSender } from "../domain/email-sender.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { PasswordResetRepository } from "../domain/password-reset-repository.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface RequestPasswordResetDeps {
  userRepository: UserRepository;
  passwordResetRepository: PasswordResetRepository;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  passwordResetTtlMs: number;
  emailSender: EmailSender;
}

export interface RequestPasswordResetInput {
  email: string;
}

export class RequestPasswordReset {
  constructor(private readonly deps: RequestPasswordResetDeps) {}

  /** Whether or not `email` resolves to a user, no branch is observable from the caller's side. */
  async execute(input: RequestPasswordResetInput): Promise<void> {
    const user = await this.deps.userRepository.findByEmail(input.email);

    // Suspended (removed) users take the same silent branch as an unknown
    // email — no token minted, no mail sent, identical (void) outcome, so
    // this neither lets a locked-out user rewrite their credentials
    // (defense-in-depth: Login/ResolveSession gate on `status !== "active"`)
    // nor becomes an account-existence/status oracle.
    if (user && user.status === "active") {
      const token = this.deps.secureTokenGenerator.next();
      const tokenHash = hashOpaqueToken(token);
      const expiresAt = new Date(this.deps.clock.now().getTime() + this.deps.passwordResetTtlMs).toISOString();

      await this.deps.passwordResetRepository.insert({
        tenantId: user.tenantId,
        userId: user.id,
        tokenHash,
        expiresAt,
      });

      await this.deps.emailSender.send(input.email, "password_reset", { token });
    } else {
      // Timing equalization: mint-and-hash a token exactly like the hit path
      // does, then discard it — no insert, no mail — so an unknown/inactive
      // email pays comparable work to a real one and isn't a timing oracle
      // for account existence (same rationale as Login's burnDummyVerify).
      const dummyToken = this.deps.secureTokenGenerator.next();
      hashOpaqueToken(dummyToken);
    }
  }
}
