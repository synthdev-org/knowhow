// docs/specs/spec-sso.md "Domain model" — the pluggable authentication-method
// seam (docs/plans/plan-sso-delivery.md Phase 1, requirements R1/R2; Phase 4
// widens it with R7-R14's oidc variant). Plain data + a domain-owned port
// only (architecture rule 3/4) — no HTTP/DB/framework types, no adapter
// logic.
//
// Phase 4: widens `AuthCredential`/`AuthOutcome` with the `oidc` variant and
// the four new outcome reasons, exactly as spec-sso.md's own domain-model
// snippet declares — additive only, per Design Principle 1; nothing outside
// this file changes shape as a result. Also adds R14's `passwordHash ===
// null` guard to `PasswordAuthenticationMethod` (the one-line change to the
// verify call, guarded before it's reached, paying the same dummy-verify
// timing cost as every other rejection branch).

import type { PasswordHasher } from "./password-hasher.js";
import type { User } from "./user.js";
import type { UserRepository } from "./user-repository.js";

/** Discriminant for {@link AuthCredential}/{@link AuthenticationMethod}. */
export type AuthMethodKind = "password" | "oidc";

/** The credential union `accounts/app` dispatches on by `.kind`. */
export type AuthCredential =
  | { kind: "password"; email: string; password: string }
  | {
      kind: "oidc";
      /** Resolved by `StartOidcLogin` before the redirect; carried through
       *  `state`, never re-derived from caller input at callback. */
      tenantId: string;
      authorizationCode: string;
      /** Must exactly match what was sent to the IdP (open-redirect guard). */
      redirectUri: string;
      pkceVerifier: string;
      nonce: string;
    };

/** The outcome union every {@link AuthenticationMethod} implementation
 *  returns. */
export type AuthOutcome =
  // `exchangedWith` (oidc path only): the configuration the code was actually exchanged under.
  | { ok: true; user: User; exchangedWith?: { issuer: string; clientId: string; allowedEmailDomain: string; clientSecretCiphertext: Buffer } }
  | { ok: false; reason: "unauthenticated" } // password: unknown/suspended/wrong password/null passwordHash (R14)
  | { ok: false; reason: "sso_required" } // password path, tenant has ssoEnforced=true (R12)
  | { ok: false; reason: "domain_not_allowed" } // oidc path, JIT gate failed (R10)
  | { ok: false; reason: "email_not_verified" } // oidc path, JIT gate failed (R10)
  | { ok: false; reason: "idp_unavailable" }; // oidc path, discovery/token/JWKS call failed (R9)

/** Minimal structural counter shape — NOT a direct `@opentelemetry/api`
 *  import, which would be a vendor-SDK reference inside domain/
 *  (architecture rule 2/4). The composition root's real OTel `Counter`
 *  satisfies this structurally. The one counter shape for all of accounts/
 *  (code-review finding: adapters/http/oidc-client-http.ts previously
 *  defined its own byte-identical `DiscoveryFailureCounter` — reuses this
 *  domain-owned shape instead, per rule 3: adapters depend on domain, never
 *  the reverse). identity/'s own `Counter` (app/metrics-counter.ts) stays a
 *  SEPARATE, structurally-identical copy rather than importing this one —
 *  identity/ is a dependency-free leaf (spec-modules.md) and must never
 *  depend on accounts/, the same "separate implementation, same shape"
 *  choice this diff already makes for `JwksOAuthTokenVerifier` vs.
 *  `HttpOidcClient`. */
export interface MetricCounter {
  add(value: number, attributes?: Record<string, string>): void;
}

/**
 * The seam (spec-sso.md Design Principle 1 — "one port, many credential
 * adapters"). Each kind has exactly one implementation; `accounts/app`
 * dispatches by `credential.kind` (a small, closed switch — new kinds are
 * additive).
 */
export interface AuthenticationMethod<K extends AuthMethodKind> {
  readonly kind: K;
  authenticate(credential: Extract<AuthCredential, { kind: K }>): Promise<AuthOutcome>;
}

export interface PasswordAuthenticationMethodDeps {
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
}

const UNAUTHENTICATED: AuthOutcome = { ok: false, reason: "unauthenticated" };

// Fixed input for the timing-equalization dummy hash below. The plaintext's
// value is irrelevant (the verify result is discarded); it only needs to be
// a constant so the cached hash is computed once per instance. Identical
// constant/comment to `login.ts`'s pre-refactor version — the value itself
// is not observable outside this class, so keeping it unchanged doesn't
// matter for R1, but matching it exactly avoids an unnecessary diff.
const DUMMY_PASSWORD = "knowhow-login-timing-equalization-dummy";

/**
 * Wraps `Login`'s pre-Phase-1 verify logic completely unchanged (R1):
 * find-user -> dummy-verify-and-reject (missing/suspended, no timing oracle)
 * -> real-verify-and-reject (wrong password) -> ok. Session minting is NOT
 * this class's concern — every `AuthenticationMethod` terminates in the
 * shared `mintSession` helper (`accounts/app/session-issuer.ts`, R2),
 * called by the use case after a `{ok: true}` outcome, not by the method
 * itself.
 */
export class PasswordAuthenticationMethod implements AuthenticationMethod<"password"> {
  readonly kind = "password" as const;

  /** Lazily computed, cached dummy hash — see {@link burnDummyVerify}. */
  private dummyHash: string | undefined;

  constructor(private readonly deps: PasswordAuthenticationMethodDeps) {}

  /**
   * Pays the same `PasswordHasher.verify` cost the found-active-user path
   * pays, against a cached dummy hash, and discards the result. Without
   * this, a missing/suspended account would reject ~instantly while a wrong
   * password paid a full argon2id verify — a timing oracle leaking account
   * existence (spec-accounts.md's "never leak account existence" contract).
   */
  private async burnDummyVerify(password: string): Promise<void> {
    this.dummyHash ??= await this.deps.passwordHasher.hash(DUMMY_PASSWORD);
    await this.deps.passwordHasher.verify(password, this.dummyHash);
  }

  async authenticate(credential: Extract<AuthCredential, { kind: "password" }>): Promise<AuthOutcome> {
    const user = await this.deps.userRepository.findByEmail(credential.email);
    if (!user || user.status !== "active") {
      await this.burnDummyVerify(credential.password);
      return UNAUTHENTICATED;
    }

    // R14 — a JIT-provisioned SSO user (`passwordHash: null`) attempting
    // password login always gets this same immediate `unauthenticated`,
    // never a crash and never `PasswordHasher.verify(password, null)`. Pays
    // the same dummy-verify cost as every other rejection branch above —
    // this must not be a faster path than the "user not found" one, or the
    // difference would itself be a timing oracle for "this email belongs to
    // an SSO-only user."
    if (user.passwordHash === null) {
      await this.burnDummyVerify(credential.password);
      return UNAUTHENTICATED;
    }

    const valid = await this.deps.passwordHasher.verify(credential.password, user.passwordHash);
    if (!valid) {
      return UNAUTHENTICATED;
    }

    return { ok: true, user };
  }
}
