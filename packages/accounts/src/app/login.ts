// accounts/app's login use case (spec-accounts.md "Invitations, login,
// password reset, and the bootstrapping subtlety"). Every failure reason
// (missing user, suspended user, wrong password) collapses to the SAME
// `{ ok: false, reason: 'unauthenticated' }` outcome — never "no such
// email," which would leak account existence.
//
// docs/plans/plan-sso-delivery.md Phase 1 (R1/R2): internally delegates to
// `PasswordAuthenticationMethod` for credential verification and the shared
// `mintSession` helper for session issuance — the seam every other
// `AuthenticationMethod` (oidc, from Phase 4) also terminates in. Public
// `LoginInput`/`LoginResult` shapes are UNCHANGED from before this refactor
// (R1's acceptance criterion: byte-identical outcomes, verified by the
// existing test suite passing unmodified).
//
// Phase 4 (R12): after password verification would otherwise have started —
// i.e. only once `PasswordAuthenticationMethod` has already returned an `ok`
// outcome, paying the SAME single `PasswordHasher.verify` cost every other
// branch pays, adding no new verify call on any branch — checks whether the
// resolved user's tenant has an active, `ssoEnforced` `OidcConfig`; if so,
// returns `{ok:false, reason:'sso_required'}` instead of minting a session.
// `oidcConfigRepository` is OPTIONAL so every pre-Phase-4 call site/test
// keeps working unchanged when SSO isn't wired (`ACCOUNTS_SSO_ENABLED=false`).
// Accepted residual risk (docs/plans/plan-sso-delivery.md Security review,
// "Timing-equalization... with one accepted residual side channel"): the
// `verify`-call-count parity above does NOT make this branch latency-
// identical to the plain wrong-password path — this lookup is one extra
// Postgres round trip the wrong-password branch never pays, a narrow timing
// side channel that could in principle distinguish "correct password,
// SSO-enforced tenant" from "wrong password" purely by response latency.
// Not closed in v1; named explicitly rather than left implied.

import { PasswordAuthenticationMethod, type MetricCounter } from "../domain/authentication-method.js";
import type { Clock } from "../domain/clock.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";
import { isPublicMailDomain } from "../domain/email-domain.js";
import { mintSession } from "./session-issuer.js";

export interface LoginDeps {
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /** R12 (Phase 4) — omit entirely (e.g. `ACCOUNTS_SSO_ENABLED=false`) to
   *  skip the enforcement check below altogether. */
  oidcConfigRepository?: Pick<OidcConfigRepository, "findByTenantId">;
  metrics?: {
    /** `knowhow.accounts.sso.login.failures{reason:"sso_required"}` —
     *  `OidcAuthenticationMethod` increments the same counter with its own
     *  five reasons; this is the one branch that lives here instead. */
    ssoLoginFailures?: MetricCounter;
  };
}

export interface LoginInput {
  email: string;
  password: string;
}

export type LoginResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "unauthenticated" }
  | { ok: false; reason: "sso_required" };

export class Login {
  private readonly passwordMethod: PasswordAuthenticationMethod;

  constructor(private readonly deps: LoginDeps) {
    this.passwordMethod = new PasswordAuthenticationMethod({
      userRepository: deps.userRepository,
      passwordHasher: deps.passwordHasher,
    });
  }

  async execute(input: LoginInput): Promise<LoginResult> {
    const outcome = await this.passwordMethod.authenticate({
      kind: "password",
      email: input.email,
      password: input.password,
    });

    if (!outcome.ok) {
      // `PasswordAuthenticationMethod.authenticate` only ever actually
      // produces `"unauthenticated"` — the four oidc-only reasons are part
      // of the SHARED `AuthOutcome` union (Design Principle 1's "one
      // outcome type, many methods"), not something this branch can
      // produce; narrowed explicitly here rather than widening
      // `LoginResult` to a union it can never really need.
      return { ok: false, reason: "unauthenticated" };
    }

    if (this.deps.oidcConfigRepository) {
      // A public-domain row is ignored at SSO start too, so enforcing it would lock the tenant out.
      const config = await this.deps.oidcConfigRepository.findByTenantId(outcome.user.tenantId);
      if (config && config.status === "active" && config.ssoEnforced && !isPublicMailDomain(config.allowedEmailDomain)) {
        this.deps.metrics?.ssoLoginFailures?.add(1, { reason: "sso_required" });
        return { ok: false, reason: "sso_required" };
      }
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
