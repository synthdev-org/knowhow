// accounts/app's public join use cases (docs/plans/plan-first-run.md Phase 3):
// preview what a link asks of its holder, then join with a password. The role
// is the literal `member` (in the repository); no input carries one.

import type { SsoLoginPort } from "@knowhow/tier1-ports";

import type { Clock } from "../domain/clock.js";
import { emailDomainMatches } from "../domain/email-domain.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { ResolvedInviteLink } from "../domain/invite-link.js";
import type { InviteLinkRepository } from "../domain/invite-link-repository.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import { NoOpSsoLoginPort } from "../domain/sso-noop.js";
import { mintSession } from "./session-issuer.js";
import { failClosedOnOutage } from "./sso-guard.js";

export interface PreviewInviteLinkDeps {
  inviteLinkRepository: Pick<InviteLinkRepository, "findByTokenHash">;
  clock: Clock;
  /** Omit for password-only. */
  sso?: Pick<SsoLoginPort, "isSsoConfigured">;
}

export type PreviewInviteLinkResult =
  | { ok: true; method: "sso" }
  | { ok: true; method: "password"; domain: string }
  | { ok: false; reason: "invalid_or_expired_link"; cause: InvalidLinkCause };

/** Why a link is unusable; for metrics only, never shown to the caller. */
export type InvalidLinkCause = "not_found" | "expired" | "creator_inactive" | "no_domain" | "lost_race";

const invalid = (cause: InvalidLinkCause) => ({ ok: false, reason: "invalid_or_expired_link", cause }) as const;

/** A link no one may use: unknown or revoked (gone), expired, or orphaned (its
 *  creator no longer an active admin). Returns the cause, or null when usable. */
function unusableCause(link: ResolvedInviteLink | null, clock: Clock): InvalidLinkCause | null {
  if (link === null) {
    return "not_found";
  }
  if (!link.creatorActiveAdmin) {
    return "creator_inactive";
  }
  return new Date(link.expiresAt) > clock.now() ? null : "expired";
}

/** What a usable link asks, in the order the join refuses: SSO configured, then no stored domain. */
async function resolveMethod(deps: PreviewInviteLinkDeps, link: ResolvedInviteLink): Promise<PreviewInviteLinkResult> {
  if (await (deps.sso ?? NoOpSsoLoginPort).isSsoConfigured(link.tenantId)) {
    return { ok: true, method: "sso" };
  }
  return link.allowedEmailDomain === null ? invalid("no_domain") : { ok: true, method: "password", domain: link.allowedEmailDomain };
}

export class PreviewInviteLink {
  constructor(private readonly deps: PreviewInviteLinkDeps) {}

  async execute(input: { token: string }): Promise<PreviewInviteLinkResult> {
    const link = await this.deps.inviteLinkRepository.findByTokenHash(hashOpaqueToken(input.token));
    const cause = unusableCause(link, this.deps.clock);
    return link !== null && cause === null ? resolveMethod(this.deps, link) : invalid(cause ?? "not_found");
  }
}

export interface JoinViaInviteLinkDeps extends PreviewInviteLinkDeps {
  inviteLinkRepository: Pick<InviteLinkRepository, "findByTokenHash" | "join">;
  sessionStore: SessionStore;
  passwordHasher: PasswordHasher;
  secureTokenGenerator: SecureTokenGenerator;
  sessionTtlMs: number;
}

export type JoinViaInviteLinkResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "invalid_or_expired_link"; cause: InvalidLinkCause }
  | { ok: false; reason: "sso_required" | "domain_not_allowed" }
  /** The member row is committed but SSO turned up in the post-commit re-check, so no session was minted. Retrying would say email-in-use; the caller must send the user to sign in. */
  | { ok: false; reason: "joined_sign_in_required" };

export class JoinViaInviteLink {
  constructor(private readonly deps: JoinViaInviteLinkDeps) {}

  /** Link usable, SSO not configured, email inside the domain; otherwise the refusal to return. */
  private async preflight(link: ResolvedInviteLink | null, email: string): Promise<JoinViaInviteLinkResult | null> {
    const cause = unusableCause(link, this.deps.clock);
    if (link === null || cause !== null) {
      return invalid(cause ?? "not_found");
    }
    const method = await resolveMethod(this.deps, link);
    if (!method.ok) {
      return method;
    }
    if (method.method === "sso") {
      return { ok: false, reason: "sso_required" };
    }
    return emailDomainMatches(email, method.domain) ? null : { ok: false, reason: "domain_not_allowed" };
  }

  /**
   * Refuses in order: link unusable; SSO configured (`sso_required`); no stored domain; email
   * outside the domain. Then throws {@link ValidationError} for a weak password
   * and `EmailAlreadyInUseError` for a taken email.
   */
  async execute(input: { token: string; email: string; password: string }): Promise<JoinViaInviteLinkResult> {
    const tokenHash = hashOpaqueToken(input.token);
    const link = await this.deps.inviteLinkRepository.findByTokenHash(tokenHash);
    const refusal = await this.preflight(link, input.email);
    if (refusal !== null || link === null) {
      return refusal ?? invalid("not_found");
    }
    assertAcceptablePassword("password", input.password);

    const passwordHash = await this.deps.passwordHasher.hash(input.password);
    // Re-checks the link under a lock: it may have been revoked or replaced since the read.
    const user = await this.deps.inviteLinkRepository.join({ tenantId: link.tenantId, tokenHash, email: input.email, passwordHash });
    if (!user) {
      return invalid("lost_race");
    }
    // The plugin owns the SSO data, so the join transaction cannot lock it (architecture rule 9). Check again once
    // the member row is committed: an admin who configured SSO meanwhile means no session is minted here. The
    // member row stays: it is a plain member of an allowed domain, and login still applies `isSsoEnforced`. The account
    // exists, so the outcome is not `sso_required` (a retry would hit email-in-use): the caller is told to sign in.
    // An outage here fails closed the same way: no session, and the caller is told to sign in.
    const configured = await failClosedOnOutage((this.deps.sso ?? NoOpSsoLoginPort).isSsoConfigured(link.tenantId));
    if (configured) {
      return { ok: false, reason: "joined_sign_in_required" };
    }
    const { token, session } = await mintSession(user, this.deps);
    return { ok: true, token, session };
  }
}
