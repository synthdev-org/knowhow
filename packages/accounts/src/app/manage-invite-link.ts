// accounts/app's invite-link management use cases (docs/plans/plan-first-run.md
// Phase 3, Q1/Q9/Q12): create-or-replace, revoke, read status. All admin only,
// through the existing `invite Member` ability. The raw token is returned once,
// by create, and never stored or readable again.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Clock } from "../domain/clock.js";
import { claimableEmailDomain } from "../domain/email-domain.js";
import { ValidationError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import { INVITE_LINK_TTL_MS } from "../domain/invite-link.js";
import type { InviteLinkRepository } from "../domain/invite-link-repository.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import { isSsoConfigured } from "./session-issuer.js";

/** Omit when SSO is off on the server: the link is then always a password link. */
type SsoLookup = Pick<OidcConfigRepository, "findByTenantId" | "findByAllowedDomain">;

export interface CreateInviteLinkDeps {
  inviteLinkRepository: Pick<InviteLinkRepository, "upsert">;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  oidcConfigRepository?: SsoLookup;
}

export interface CreateInviteLinkInput {
  actingUserId: string;
  actingRole: Role;
  tenantId: string;
  /** Ignored while SSO is configured; required (and checked) otherwise. */
  allowedEmailDomain?: string;
}

export interface CreateInviteLinkResult {
  /** Shown once. */
  token: string;
  allowedEmailDomain: string | null;
  expiresAt: string;
}

export class CreateInviteLink {
  constructor(private readonly deps: CreateInviteLinkDeps) {}

  /** May throw {@link ValidationError} (no domain, a public mail domain, or one
   *  another organisation holds an active SSO config for) or `ForbiddenError`. */
  async execute(input: CreateInviteLinkInput): Promise<CreateInviteLinkResult> {
    assertCan(defineAbilityFor(input.actingRole), "invite", "Member");

    const sso = this.deps.oidcConfigRepository;
    let allowedEmailDomain: string | null = null;
    if (!sso || !(await isSsoConfigured(sso, input.tenantId))) {
      allowedEmailDomain = claimableEmailDomain(input.allowedEmailDomain ?? "");
      const claim = await sso?.findByAllowedDomain(allowedEmailDomain);
      if (claim && claim.tenantId !== input.tenantId) {
        throw new ValidationError("allowedEmailDomain", "another organisation uses single sign-on for this domain");
      }
    }

    const token = this.deps.secureTokenGenerator.next();
    const expiresAt = new Date(this.deps.clock.now().getTime() + INVITE_LINK_TTL_MS).toISOString();
    await this.deps.inviteLinkRepository.upsert({
      tenantId: input.tenantId,
      allowedEmailDomain,
      createdByUserId: input.actingUserId,
      tokenHash: hashOpaqueToken(token),
      expiresAt,
    });
    return { token, allowedEmailDomain, expiresAt };
  }
}

export interface RevokeInviteLinkInput {
  actingRole: Role;
  tenantId: string;
}

export class RevokeInviteLink {
  constructor(private readonly deps: { inviteLinkRepository: Pick<InviteLinkRepository, "delete"> }) {}

  /** Idempotent: revoking when there is no link succeeds. */
  async execute(input: RevokeInviteLinkInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "invite", "Member");
    await this.deps.inviteLinkRepository.delete(input.tenantId);
  }
}

export interface InviteLinkStatus {
  /** `null` when the tenant has no link. Never the token. */
  link: { allowedEmailDomain: string | null; expiresAt: string; expired: boolean } | null;
  /** The link form hides its domain field when true. */
  ssoConfigured: boolean;
}

export class GetInviteLinkStatus {
  constructor(
    private readonly deps: {
      inviteLinkRepository: Pick<InviteLinkRepository, "findByTenantId">;
      clock: Clock;
      oidcConfigRepository?: Pick<OidcConfigRepository, "findByTenantId">;
    },
  ) {}

  async execute(input: RevokeInviteLinkInput): Promise<InviteLinkStatus> {
    assertCan(defineAbilityFor(input.actingRole), "invite", "Member");
    const [link, ssoConfigured] = await Promise.all([
      this.deps.inviteLinkRepository.findByTenantId(input.tenantId),
      this.deps.oidcConfigRepository ? isSsoConfigured(this.deps.oidcConfigRepository, input.tenantId) : false,
    ]);
    return {
      link: link && {
        allowedEmailDomain: link.allowedEmailDomain,
        expiresAt: link.expiresAt,
        expired: new Date(link.expiresAt) <= this.deps.clock.now(),
      },
      ssoConfigured,
    };
  }
}
