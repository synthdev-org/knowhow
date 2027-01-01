// SSO callback use case. The plugin proves who signed in (and in which tenant); everything that touches
// accounts data stays here: the user row (accounts is its only writer), the invitation role, the identity link
// and the session (mintSession is the only minting path). The plugin never sees or returns a session.
//
// First sign-in is a two-step handshake: the plugin answers `needs_resolution`, we find-or-create the user, then
// `linkIdentity`. A failed link leaves a harmless passwordless user; the retry finds it and converges.
import type { SsoCompleteFailure, SsoLoginPort } from "@knowhow/tier1-ports";

import type { MetricCounter } from "../domain/authentication-method.js";
import type { Clock } from "../domain/clock.js";
import { EmailAlreadyInUseError } from "../domain/errors.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Role } from "../domain/role.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { User } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";
import { mintSession } from "./session-issuer.js";

export interface CompleteSsoLoginDeps {
  sso: Pick<SsoLoginPort, "completeLogin" | "linkIdentity" | "abandonLogin">;
  userRepository: Pick<UserRepository, "findByEmail" | "findById">;
  invitationRepository: Pick<InvitationRepository, "provisionSsoUser">;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /** Optional directory-group sink (G5). Never throws; its failure never blocks the sign-in. */
  // eslint-disable-next-line no-unused-vars -- parameter name in a type signature
  directorySync?: { execute(input: { tenantId: string; userId: string }): Promise<unknown> };
  metrics?: { loginFailures?: MetricCounter; loginSuccesses?: MetricCounter; jitProvisioned?: MetricCounter };
}

export interface CompleteSsoLoginInput {
  state: string;
  authorizationCode: string;
  /** Host-built, never caller-supplied. */
  redirectUri: string;
  browserBinding: string | null;
}

export type CompleteSsoLoginResult = { ok: true; token: string; session: Session; /** The user's role now, for the audit event: the session carries none. */ role: Role } | { ok: false; reason: SsoCompleteFailure };

export class CompleteSsoLogin {
  private readonly deps: CompleteSsoLoginDeps;

  constructor(deps: CompleteSsoLoginDeps) {
    this.deps = deps;
  }

  /** `metricReason` only refines the counter label (bounded set); the caller and the redirect still see `reason`. */
  private fail(reason: SsoCompleteFailure, metricReason: string = reason): CompleteSsoLoginResult {
    this.deps.metrics?.loginFailures?.add(1, { reason: metricReason });
    return { ok: false, reason };
  }

  /** The IdP refused on the callback: end the attempt. Best effort. */
  async abandon(input: { state: string; browserBinding: string | null }): Promise<boolean> {
    return (await this.deps.sso.abandonLogin(input)).ok;
  }

  async execute(input: CompleteSsoLoginInput): Promise<CompleteSsoLoginResult> {
    const outcome = await this.deps.sso.completeLogin(input);
    if (!outcome.ok) {
      return this.fail(outcome.reason);
    }

    let user: User | null;
    if (outcome.resolution === "existing_identity") {
      user = await this.deps.userRepository.findById(outcome.tenantId, outcome.userId);
      if (user === null || user.status !== "active") {
        return this.fail("unauthenticated", "identity_user_inactive");
      }
    } else {
      const resolved = await this.findOrProvision(outcome.tenantId, outcome.email);
      if (resolved === null) {
        return this.fail("unauthenticated", "email_not_eligible");
      }
      const linked = await this.deps.sso.linkIdentity({ tenantId: outcome.tenantId, userId: resolved.id, issuer: outcome.issuer, subject: outcome.subject });
      if (!linked.ok) {
        return linked.reason === "conflict" ? this.fail("unauthenticated", "identity_conflict") : this.fail("idp_unavailable", "link_unavailable");
      }
      user = resolved;
    }

    const { token, session } = await mintSession(user, this.deps);
    this.deps.metrics?.loginSuccesses?.add(1);
    await this.deps.directorySync?.execute({ tenantId: user.tenantId, userId: user.id });
    return { ok: true, token, session, role: user.role };
  }

  /** An active user of this tenant (existing or just created), or null when the email belongs to anyone else. */
  private async findOrProvision(tenantId: string, email: string): Promise<User | null> {
    const eligible = (u: User | null): User | null => (u !== null && u.tenantId === tenantId && u.status === "active" ? u : null);
    const existing = await this.deps.userRepository.findByEmail(email);
    if (existing !== null) {
      return eligible(existing);
    }
    try {
      // One transaction: the invitation decides the role and is claimed only if the user row is written.
      const created = await this.deps.invitationRepository.provisionSsoUser(tenantId, email);
      this.deps.metrics?.jitProvisioned?.add(1);
      return created;
    } catch (error) {
      if (error instanceof EmailAlreadyInUseError) {
        // Lost a race with another first sign-in: converge on the winner's row.
        return eligible(await this.deps.userRepository.findByEmail(email));
      }
      throw error;
    }
  }
}
