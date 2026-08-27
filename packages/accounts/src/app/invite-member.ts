// accounts/app's invite-teammate use case (spec-accounts.md "Invitations,
// login, password reset..." — creates only an accounts.invitation row and
// sends the invite email; no accounts.user row exists until acceptance,
// Decision log #12).

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Clock } from "../domain/clock.js";
import type { EmailSender } from "../domain/email-sender.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import type { Role } from "../domain/role.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";

export interface InviteMemberDeps {
  invitationRepository: InvitationRepository;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  invitationTtlMs: number;
  emailSender: EmailSender;
}

export interface InviteMemberInput {
  actingUserId: string;
  actingRole: Role;
  tenantId: string;
  email: string;
  role: Role;
}

export interface InviteMemberResult {
  invitationId: string;
}

export class InviteMember {
  constructor(private readonly deps: InviteMemberDeps) {}

  async execute(input: InviteMemberInput): Promise<InviteMemberResult> {
    assertCan(defineAbilityFor(input.actingRole), "invite", "Member");

    const token = this.deps.secureTokenGenerator.next();
    const tokenHash = hashOpaqueToken(token);
    const expiresAt = new Date(this.deps.clock.now().getTime() + this.deps.invitationTtlMs).toISOString();

    const invitation = await this.deps.invitationRepository.insert({
      tenantId: input.tenantId,
      email: input.email,
      role: input.role,
      invitedByUserId: input.actingUserId,
      tokenHash,
      expiresAt,
    });

    await this.deps.emailSender.send(input.email, "invitation", {
      token,
      tenantId: input.tenantId,
    });

    return { invitationId: invitation.id };
  }
}
