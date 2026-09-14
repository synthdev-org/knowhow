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
// resolved user's tenant currently enforces SSO; if so, returns
// `{ok:false, reason:'sso_required'}` instead of minting a session.
// `ssoProvider` is OPTIONAL so every pre-Phase-4 call site/test keeps
// working unchanged when SSO isn't wired (`ACCOUNTS_SSO_ENABLED=false`).
// Accepted residual risk (docs/plans/plan-sso-delivery.md Security review,
// "Timing-equalization... with one accepted residual side channel"): the
// `verify`-call-count parity above does NOT make this branch latency-
// identical to the plain wrong-password path — this lookup is one extra
// round trip the wrong-password branch never pays, a narrow timing side
// channel that could in principle distinguish "correct password, SSO-
// enforced tenant" from "wrong password" purely by response latency. Not
// closed in v1; named explicitly rather than left implied.
//
// plan-knowhow-phase-3.md Phase 4 — this check moved off the direct
// `OidcConfigRepository.findByTenantId` read (deleted this phase, along with
// `accounts/adapters/postgres/pg-oidc-config-repository.ts`) onto
// `SsoProvider.isSsoEnforced` (`@knowhow/tier1-ports`), the R12-equivalent
// port method spec-tier1-sso-extraction-port.md's own Design principle
// already names for exactly this call site. `isSsoEnforced` resolves to
// `false`, never throws, whenever SSO isn't configured, the plugin is
// absent, or the plugin call itself fails — but in MANAGED mode the real
// provider is always wired process-wide (ADR 0009 "Gate 2 managed"), so a
// per-tenant lapsed license does NOT make this call fail closed on its own:
// the real provider would still answer truthfully from that tenant's own
// `oidc_config` row. ADR 0009's own text ("the seven OIDC use cases") and
// PL5's Acceptance criterion ("a managed-mode integration test asserts a
// tenant with disabled license status gets ... isSsoEnforced -> false even
// though the real SsoProvider is activated process-wide") both require this
// call site to carry the SAME per-tenant managed-mode license gate the other
// seven use cases in this package carry — unlike an earlier revision of this
// file, which left it ungated on the mistaken premise that "fails closed
// when the port itself is absent/broken" already covers "fails closed when
// THIS tenant's managed license has lapsed while the port is present and
// healthy". `outcome.user.tenantId` is available here directly (unlike
// `resolveLoginMethod`'s email-first lookup, which had no tenantId to gate
// on before delegating — closed via a port-contract change, see
// resolve-login-method.ts's own header comment), so gating before the call
// is straightforward and follows the exact `isSsoLicenseGateOpen` pattern
// every other gated call site already uses.

import { PasswordAuthenticationMethod, type MetricCounter } from "../domain/authentication-method.js";
import type { Clock } from "../domain/clock.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { UserRepository } from "../domain/user-repository.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";
import { mintSession } from "./session-issuer.js";

import { withTimeout } from "@knowhow/timeouts";
import type { SsoProvider } from "@knowhow/tier1-ports";

import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

export interface LoginDeps extends SsoLicenseGateDeps {
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /** R12 (Phase 4) — omit entirely (e.g. `ACCOUNTS_SSO_ENABLED=false`) to
   *  skip the enforcement check below altogether. */
  ssoProvider?: Pick<SsoProvider, "isSsoEnforced">;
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

    if (this.deps.ssoProvider) {
      // ADR 0009 Gate 2 "managed" / PL5 — a no-op (always open) in self-hosted
      // mode or when SSO's own gate deps weren't wired (see this file's
      // header comment and sso-provider-license-gate.ts's own doc comment).
      // Denying here degrades to the SAME "not enforced" answer
      // `NoOpSsoProvider.isSsoEnforced` returns, so a lapsed-license tenant's
      // users fall back to ordinary password login rather than being locked
      // out behind an SSO requirement their tenant is no longer entitled to.
      const gateOpen = await isSsoLicenseGateOpen(this.deps, outcome.user.tenantId, "isSsoEnforced");
      const ssoEnforced = gateOpen && (await this.callSsoProviderIsSsoEnforced(outcome.user.tenantId));
      if (ssoEnforced) {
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

  /**
   * Races `ssoProvider.isSsoEnforced` against `DEFAULT_SSO_PROVIDER_TIMEOUT_MS`
   * — a timeout degrades to `false` (not enforced), the SAME fail-OPEN
   * (with respect to SSO enforcement — never mistake this for fail-closed)
   * answer `NoOpSsoProvider.isSsoEnforced` returns, so a hung plugin call
   * never blocks password login. Warns exactly like every other SsoProvider
   * call site so a timeout in production is never silent.
   */
  private async callSsoProviderIsSsoEnforced(tenantId: string): Promise<boolean> {
    try {
      return await withTimeout(this.deps.ssoProvider!.isSsoEnforced(tenantId), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.isSsoEnforced");
    } catch (err) {
      warnSsoProviderFailure("isSsoEnforced", tenantId, err);
      return false;
    }
  }
}
