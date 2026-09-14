// accounts/app's SSO-callback use case (spec-sso.md R9/R10, R11's
// first-success flip, R13's flip-side): exchange the code, verify claims,
// JIT-provision or resolve the existing identity, mint a session via the
// shared `mintSession` helper, and — on the tenant's FIRST successful
// completion — flip `oidc_config.has_been_used_successfully` to `true`.
//
// R8's callback-time half: an unrecognized, already-consumed, or expired
// `state` is rejected BEFORE any code exchange is attempted.
//
// Refactored (plan-knowhow-phase-3.md Phase 2 — "Introduce the SsoProvider
// port with zero behavior change") to delegate one level further out: this
// use case no longer constructs/calls `OidcLoginAttemptRepository`/
// `AuthenticationMethod`/`OidcConfigRepository` directly — it delegates the
// entire exchange-and-authenticate sequence, including R8's state check and
// R11's `markUsedSuccessfully` flip, to an injected `SsoProvider`
// (`@knowhow/tier1-ports`). This use case's own external contract
// (`CompleteOidcLoginInput`/`CompleteOidcLoginResult`) is UNCHANGED — its
// callers (the HTTP handler) see zero behavior difference.
//
// Design principle 4 / spec-tier1-sso-extraction-port.md Requirement EP5 —
// the single most safety-critical part of this refactor: `SsoProvider`
// never writes `accounts.user` (rule 11 applied at the plugin boundary).
// On a `needs_provisioning` resolution, THIS use case calls
// `UserRepository.insert` itself BEFORE calling
// `ssoProvider.linkProvisionedUser` — never the reverse, never skipped. An
// `existing_identity` resolution never calls `UserRepository.insert` at all.

import type {
  CompleteSsoLoginInput,
  CompleteSsoLoginResult,
  LinkProvisionedUserInput,
  SsoProvider,
} from "@knowhow/tier1-ports";
import { withTimeout } from "@knowhow/timeouts";

import type { Clock } from "../domain/clock.js";
import type { MetricCounter } from "../domain/authentication-method.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { User } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";
import { EmailAlreadyInUseError } from "../domain/errors.js";
import { mintSession } from "./session-issuer.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

export interface CompleteOidcLoginDeps extends SsoLicenseGateDeps {
  /** Only the two `SsoProvider` methods this use case calls — this file
   *  narrows the port to what it actually consumes, matching this file's
   *  own pre-refactor `Pick<...>` convention for every other collaborator
   *  below. */
  ssoProvider: Pick<SsoProvider, "completeLogin" | "linkProvisionedUser">;
  /** Only the two `UserRepository` methods this use case needs: `insert`
   *  for the JIT-provisioning branch (Design principle 4 above — this is
   *  the ONLY place in this file `accounts.user` is written), `findById`
   *  to hydrate the full `User` for `mintSession` on an `existing_identity`
   *  resolution (`SsoProvider.completeLogin` returns only `userId`, not a
   *  full `User`). */
  userRepository: Pick<UserRepository, "insert" | "findById">;
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
  /**
   * Restores the pre-Phase-2 observability this use case's own callback
   * flow used to get for free via `OidcAuthenticationMethod`'s injected
   * metrics (now orphaned/unwired — see main.ts's composition-root
   * comment). Optional so tests and any caller that doesn't wire metrics
   * still compile; every real composition root should supply both.
   */
  metrics?: {
    /** `knowhow.accounts.sso.login.failures{reason}` — the SAME counter
     *  `Login`'s own R12 `sso_required` reason already increments; this
     *  restores the OIDC callback flow's five reasons (R9/R10) as
     *  additional labels on it, matching pre-Phase-2 behavior exactly. */
    loginFailures?: MetricCounter;
    /** `knowhow.accounts.sso.jit_provisioned` — incremented exactly once
     *  per successful JIT-provisioned login, matching
     *  `OidcAuthenticationMethod`'s pre-Phase-2 behavior exactly. */
    jitProvisioned?: MetricCounter;
  };
}

export interface CompleteOidcLoginInput {
  /** The raw `state` query param the IdP redirect carried back. */
  state: string;
  authorizationCode: string;
  /** Must exactly match what `StartOidcLogin` sent (the fixed
   *  `ACCOUNTS_OIDC_REDIRECT_BASE_URL`-derived value, never caller-supplied). */
  redirectUri: string;
}

/** UNCHANGED by this refactor — same external contract, same five failure
 *  reasons, same success shape. This is the "zero behavior change" bar the
 *  parent plan's Phase 2 holds this use case's own CALLERS to. */
export type CompleteOidcLoginResult =
  | { ok: true; token: string; session: Session }
  | { ok: false; reason: "invalid_or_expired_attempt" }
  | { ok: false; reason: "unauthenticated" }
  | { ok: false; reason: "domain_not_allowed" }
  | { ok: false; reason: "email_not_verified" }
  | { ok: false; reason: "idp_unavailable" };

// Structured, non-silent signal for a timed-out or misbehaving `SsoProvider` call — required
// even before Phase 4's OTel counter exists (this phase's own "Observability & rollback"
// bullet). Shared across every SsoProvider-backed use case in this package — see
// sso-provider-call-warn.ts (code-review finding, fixed 2026-09-10 — this was the one file that
// had already extracted its own local copy of this helper).

export class CompleteOidcLogin {
  constructor(private readonly deps: CompleteOidcLoginDeps) {}

  /**
   * Bounded-timeout wrapper around `ssoProvider.completeLogin`. Unlike every
   * other `SsoProvider` result, `CompleteSsoLoginResult`'s failure union
   * carries no `"unavailable"` reason of its own — `"idp_unavailable"` is
   * its typed equivalent here: from this use case's perspective, a
   * hung/broken plugin call on the authentication path IS "the identity
   * provider could not be reached", the same fail-closed answer a real
   * IdP outage would produce (Design principle 6).
   */
  private async callCompleteLogin(input: CompleteSsoLoginInput): Promise<CompleteSsoLoginResult> {
    try {
      return await withTimeout(this.deps.ssoProvider.completeLogin(input), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "ssoProvider.completeLogin");
    } catch (err) {
      warnSsoProviderFailure("completeLogin", undefined, err);
      return { ok: false, reason: "idp_unavailable" };
    }
  }

  /**
   * Bounded-timeout wrapper around `ssoProvider.linkProvisionedUser`.
   * `LinkProvisionedUserResult` already carries a typed `"unavailable"`
   * reason, so a timeout/misbehaving call collapses to exactly that —
   * the plugin call itself looking like it "failed with unavailable",
   * never an uncaught `TimeoutError` past this use case's boundary.
   */
  private async callLinkProvisionedUser(input: LinkProvisionedUserInput): Promise<boolean> {
    try {
      const result = await withTimeout(
        this.deps.ssoProvider.linkProvisionedUser(input),
        DEFAULT_SSO_PROVIDER_TIMEOUT_MS,
        "ssoProvider.linkProvisionedUser",
      );
      return result.ok;
    } catch (err) {
      warnSsoProviderFailure("linkProvisionedUser", input.tenantId, err);
      return false;
    }
  }

  async execute(input: CompleteOidcLoginInput): Promise<CompleteOidcLoginResult> {
    const result = await this.callCompleteLogin(input);

    if (!result.ok) {
      // CompleteSsoLoginResult's failure union is identical to this use
      // case's own — a direct passthrough, same reasons R9/R10 always
      // produced.
      this.deps.metrics?.loginFailures?.add(1, { reason: result.reason });
      return { ok: false, reason: result.reason };
    }

    // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — a no-op
    // in self-hosted mode (see sso-provider-license-gate.ts's own doc
    // comment). `CompleteOidcLoginInput` carries no `tenantId` (the tenant is
    // resolved BY the real provider from the opaque `state`), so — unlike
    // every other gated call site in this file's siblings — this check runs
    // AFTER `callCompleteLogin` resolves rather than before it is invoked;
    // its RESULT (the tenant now being denied) is what must never reach
    // session-minting/JIT-provisioning below, which is the property that
    // actually matters (a lapsed-license tenant's SSO login must not keep
    // succeeding indefinitely, ADR 0009 Requirement PL5).
    if (!(await isSsoLicenseGateOpen(this.deps, result.tenantId, "completeLogin"))) {
      this.deps.metrics?.loginFailures?.add(1, { reason: "idp_unavailable" });
      return { ok: false, reason: "idp_unavailable" };
    }

    let user: User;

    if (result.resolution === "existing_identity") {
      const existing = await this.deps.userRepository.findById(result.tenantId, result.userId);
      if (!existing || existing.status !== "active") {
        // Defensive — architecture rule 12 applied to this use case's own
        // UserRepository lookup, not just the ssoProvider call: never trust
        // that a resolution the plugin reported a moment ago still holds.
        this.deps.metrics?.loginFailures?.add(1, { reason: "unauthenticated" });
        return { ok: false, reason: "unauthenticated" };
      }
      user = existing;
    } else {
      // needs_provisioning — Design principle 4 / Requirement EP5, the
      // single most safety-critical ordering in this entire refactor:
      // UserRepository.insert happens HERE, BEFORE
      // ssoProvider.linkProvisionedUser is ever called. The plugin never
      // writes accounts.user (rule 11 applied at the plugin boundary).
      //
      // `insert` can throw `EmailAlreadyInUseError` (globally-unique-email
      // violation) — unlike RegisterAccount/AcceptInvitation, this use
      // case's own contract promises callers a typed `CompleteOidcLoginResult`
      // union and never documents a throw. This is reachable in practice: if
      // a PRIOR completion for the same identity got this far but then
      // failed the license-gate re-check or `linkProvisionedUser` below
      // (architecture rule 12 — treat every port call as if it could fail),
      // the user row it inserted is left unlinked, and the next login
      // attempt resolves `needs_provisioning` again and retries this same
      // insert. Fail closed the same way every other failure in this method
      // does, instead of letting the error escape as an unhandled rejection.
      try {
        user = await this.deps.userRepository.insert({
          tenantId: result.tenantId,
          email: result.email,
          passwordHash: null,
          role: "member",
        });
      } catch (err) {
        if (err instanceof EmailAlreadyInUseError) {
          this.deps.metrics?.loginFailures?.add(1, { reason: "idp_unavailable" });
          return { ok: false, reason: "idp_unavailable" };
        }
        throw err;
      }

      // ADR 0009 Gate 2 "managed" — a SEPARATE gate call, deliberately, not
      // a reuse of the completeLogin gate's own outcome above: this is its
      // own named call site (plan-knowhow-phase-3.md Phase 4's own bullet
      // list — configure/update/disable/getConfig/completeLogin/
      // linkProvisionedUser), denying BEFORE `ssoProvider.linkProvisionedUser`
      // is ever called on a license state that changed between the two
      // checks. `UserRepository.insert` above already happened — Design
      // principle 4's ordering (insert BEFORE linkProvisionedUser) still
      // holds unconditionally; a denial here degrades identically to the
      // real provider's own `linkProvisionedUser` call failing, which this
      // use case already handles as `idp_unavailable` (never a crash, never
      // a silently-orphaned session).
      if (!(await isSsoLicenseGateOpen(this.deps, result.tenantId, "linkProvisionedUser"))) {
        this.deps.metrics?.loginFailures?.add(1, { reason: "idp_unavailable" });
        return { ok: false, reason: "idp_unavailable" };
      }

      const linked = await this.callLinkProvisionedUser({
        tenantId: result.tenantId,
        userId: user.id,
        subject: result.subject,
      });
      if (!linked) {
        this.deps.metrics?.loginFailures?.add(1, { reason: "idp_unavailable" });
        return { ok: false, reason: "idp_unavailable" };
      }
      this.deps.metrics?.jitProvisioned?.add(1);
    }

    const { token, session } = await mintSession(user, {
      sessionStore: this.deps.sessionStore,
      secureTokenGenerator: this.deps.secureTokenGenerator,
      clock: this.deps.clock,
      sessionTtlMs: this.deps.sessionTtlMs,
    });

    return { ok: true, token, session };
  }
}
