// accounts/app's login use case (spec-accounts.md "Invitations, login,
// password reset, and the bootstrapping subtlety"). Every failure reason
// (missing user, suspended user, wrong password) collapses to the SAME
// `{ ok: false, reason: 'unauthenticated' }` outcome — never "no such
// email," which would leak account existence.
//
// Delegates credential verification to `PasswordAuthenticationMethod` and
// session issuance to the shared `mintSession` helper.

import type { SsoLoginPort } from "@knowhow/tier1-ports";

import { PasswordAuthenticationMethod, type MetricCounter } from "../domain/authentication-method.js";
import { SsoUnavailableError } from "../domain/errors.js";
import type { Clock } from "../domain/clock.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import { NoOpSsoLoginPort } from "../domain/sso-noop.js";
import type { UserRepository } from "../domain/user-repository.js";
import { mintSession } from "./session-issuer.js";

export interface LoginDeps {
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /** Omit for password-only: the no-op port never enforces SSO. */
  sso?: Pick<SsoLoginPort, "isSsoEnforced">;
  /** `knowhow.accounts.sso.login.failures{reason:"sso_required"}`. */
  metrics?: { ssoLoginFailures?: MetricCounter };
}

export interface LoginInput {
  email: string;
  password: string;
}

export type LoginResult = { ok: true; token: string; session: Session } | { ok: false; reason: "unauthenticated" } | { ok: false; reason: "sso_required" } | { ok: false; reason: "sso_unavailable" };

export class Login {
  private readonly passwordMethod: PasswordAuthenticationMethod;

  constructor(private readonly deps: LoginDeps) {
    this.passwordMethod = new PasswordAuthenticationMethod({
      userRepository: deps.userRepository,
      passwordHasher: deps.passwordHasher,
    });
  }

  /** `skipSsoCheck` is for the claim flow only: it logs in the admin of a tenant created moments ago, which cannot have SSO configured, so a plugin outage must not fail the claim. */
  async execute(input: LoginInput, options: { skipSsoCheck?: boolean } = {}): Promise<LoginResult> {
    // Started alongside the password verify (not before it: enforcement must not be probeable without the password) so a correct password costs no more
    // wall time than max(verify, plugin) and a wrong one never waits on the plugin. The no-op catch stops an unawaited rejection on the wrong-password path.
    let ssoEnforced: Promise<boolean> | undefined;
    const outcome = await this.passwordMethod.authenticate(
      { kind: "password", email: input.email, password: input.password },
      (user) => {
        if (options.skipSsoCheck === true) return;
        ssoEnforced = (this.deps.sso ?? NoOpSsoLoginPort).isSsoEnforced(user.tenantId);
        ssoEnforced.catch(() => undefined);
      },
    );

    if (!outcome.ok) {
      return { ok: false, reason: "unauthenticated" };
    }

    // Fails closed on a plugin outage (see sso-guard): the password was right, so telling the user it is an outage leaks nothing.
    try {
      if (ssoEnforced !== undefined && (await ssoEnforced)) {
        this.deps.metrics?.ssoLoginFailures?.add(1, { reason: "sso_required" });
        return { ok: false, reason: "sso_required" };
      }
    } catch (error) {
      if (!(error instanceof SsoUnavailableError)) {
        throw error;
      }
      this.deps.metrics?.ssoLoginFailures?.add(1, { reason: "sso_unavailable" });
      return { ok: false, reason: "sso_unavailable" };
    }

    const { token, session } = await mintSession(outcome.user, {
      sessionStore: this.deps.sessionStore,
      secureTokenGenerator: this.deps.secureTokenGenerator,
      clock: this.deps.clock,
      sessionTtlMs: this.deps.sessionTtlMs,
    });

    return { ok: true, token, session };
  }
}
