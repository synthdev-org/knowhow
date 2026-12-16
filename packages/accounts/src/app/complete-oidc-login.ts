// accounts/app's SSO-callback use case (spec-sso.md R9/R10, R11's
// first-success flip, R13's flip-side): exchange the code, verify claims,
// JIT-provision or resolve the existing identity (all delegated to
// `OidcAuthenticationMethod`, the `AuthenticationMethod` seam's `oidc`
// implementation), mint a session via Phase 1's shared `mintSession`, and —
// on the tenant's FIRST successful completion — flip
// `oidc_config.has_been_used_successfully` to `true`.
//
// R8's callback-time half: an unrecognized, already-consumed, or expired
// `state`, or a browser without that attempt's binding secret, is rejected
// BEFORE the attempt is consumed or any code exchange is attempted — the one
// outcome reason (`invalid_or_expired_attempt`) that isn't part of
// `AuthOutcome`'s own union, since it's about the pre-auth attempt record,
// not the credential itself.

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { AuthenticationMethod, MetricCounter } from "../domain/authentication-method.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { OidcLoginAttemptRepository } from "../domain/oidc-login-attempt-repository.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import { mintSession } from "./session-issuer.js";

export interface CompleteOidcLoginDeps {
  oidcLoginAttemptRepository: Pick<OidcLoginAttemptRepository, "findByStateHash" | "markConsumed">;
  oidcAuthenticationMethod: Pick<AuthenticationMethod<"oidc">, "authenticate">;
  oidcConfigRepository: Pick<OidcConfigRepository, "markUsedSuccessfully">;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  metrics?: {
    /** `knowhow.accounts.sso.login.failures{reason:"binding_mismatch"}`. */
    loginFailures?: MetricCounter;
    /** `knowhow.accounts.sso.login.successes`. */
    loginSuccesses?: MetricCounter;
  };
}

export interface CompleteOidcLoginInput {
  /** The raw `state` query param the IdP redirect carried back. */
  state: string;
  authorizationCode: string;
  /** The binding secret from the callback request's cookie, if it sent one. */
  browserBinding: string | undefined;
  /** Must exactly match what `StartOidcLogin` sent (the fixed
   *  `ACCOUNTS_OIDC_REDIRECT_BASE_URL`-derived value, never caller-supplied). */
  redirectUri: string;
}

export type CompleteOidcLoginResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "invalid_or_expired_attempt" }
  | { ok: false; reason: "unauthenticated" }
  | { ok: false; reason: "domain_not_allowed" }
  | { ok: false; reason: "email_not_verified" }
  | { ok: false; reason: "idp_unavailable" };

const INVALID_OR_EXPIRED_ATTEMPT: CompleteOidcLoginResult = { ok: false, reason: "invalid_or_expired_attempt" };

export class CompleteOidcLogin {
  constructor(private readonly deps: CompleteOidcLoginDeps) {}

  /** Ends the attempt the IdP refused. `false` for a callback that is not this
   *  browser's pending attempt, so anonymous requests cannot inflate `idp_error`. */
  async abandon(state: string, browserBinding: string | undefined): Promise<boolean> {
    const attempt = await this.pendingAttempt(state, browserBinding);
    if (!attempt) {
      return false;
    }
    return this.deps.oidcLoginAttemptRepository.markConsumed(attempt.tenantId, attempt.id);
  }

  private async pendingAttempt(state: string, browserBinding: string | undefined) {
    const attempt = await this.deps.oidcLoginAttemptRepository.findByStateHash(hashOpaqueToken(state));

    if (!attempt || attempt.consumedAt !== null || new Date(attempt.expiresAt) < this.deps.clock.now()) {
      return undefined;
    }

    // Login CSRF (D5): only the browser that started the attempt may finish it.
    // Not consumed on failure, so a forged callback cannot burn a real attempt.
    const { nonce } = attempt;
    if (nonce === null || browserBinding === undefined || hashOpaqueToken(browserBinding).toString("hex") !== attempt.browserBindingHash) {
      this.deps.metrics?.loginFailures?.add(1, { reason: "binding_mismatch" });
      return undefined;
    }
    return { ...attempt, nonce };
  }

  async execute(input: CompleteOidcLoginInput): Promise<CompleteOidcLoginResult> {
    const attempt = await this.pendingAttempt(input.state, input.browserBinding);
    if (!attempt) {
      return INVALID_OR_EXPIRED_ATTEMPT;
    }

    // Single-use (R8) — consumed BEFORE the exchange is attempted; the
    // authorization code itself is already one-shot per the OIDC spec (NFR
    // "Reliability" — "no automatic retry of a consumed authorization code"),
    // so there is no scenario where leaving `state` usable a moment longer
    // would help a legitimate retry.
    // `false`: a concurrent callback consumed it between the read and this write.
    if (!(await this.deps.oidcLoginAttemptRepository.markConsumed(attempt.tenantId, attempt.id))) {
      return INVALID_OR_EXPIRED_ATTEMPT;
    }

    const outcome = await this.deps.oidcAuthenticationMethod.authenticate({
      kind: "oidc",
      tenantId: attempt.tenantId,
      authorizationCode: input.authorizationCode,
      redirectUri: input.redirectUri,
      pkceVerifier: attempt.pkceVerifier,
      nonce: attempt.nonce,
    });

    if (!outcome.ok) {
      switch (outcome.reason) {
        case "domain_not_allowed":
        case "email_not_verified":
        case "idp_unavailable":
          return { ok: false, reason: outcome.reason };
        default:
          // "unauthenticated" (identity resolved but the linked user is
          // suspended/gone) and the never-actually-emitted-here
          // "sso_required" (that reason only ever comes from `Login`'s
          // password path, R12) both collapse to the same uniform rejection.
          return { ok: false, reason: "unauthenticated" };
      }
    }

    const { token, session } = await mintSession(outcome.user, {
      sessionStore: this.deps.sessionStore,
      secureTokenGenerator: this.deps.secureTokenGenerator,
      clock: this.deps.clock,
      sessionTtlMs: this.deps.sessionTtlMs,
    });

    // R11's precondition flag. Conditional on what was exchanged: an admin may
    // have saved another issuer, client id or domain while the IdP call was in flight.
    if (outcome.exchangedWith) {
      await this.deps.oidcConfigRepository.markUsedSuccessfully(attempt.tenantId, outcome.exchangedWith);
    }

    this.deps.metrics?.loginSuccesses?.add(1);
    return { ok: true, token, session };
  }
}
