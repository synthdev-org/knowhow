// Minimal structural shape for an OTel-style Counter — the same
// "any object with an `.add(value, attributes)` method satisfies this
// structurally, real or faked" convention accounts/domain/
// authentication-method.ts's own `MetricCounter` uses. A SEPARATE,
// structurally-identical copy, not an import of that one (code-review
// finding considered and rejected): identity/ stays a dependency-free leaf
// (no `@opentelemetry/api` import, no `@knowhow/accounts` import —
// spec-modules.md fixes identity/ as "a second shared leaf, depending only
// on tenancy/") — the same "separate implementation, same shape" choice
// this package's own jwks-oauth-token-verifier.ts already makes for
// `JwksOAuthTokenVerifier` vs. `HttpOidcClient`.
//
// Real counters (`identity_oauth_resolution_failures_total`,
// `identity_oauth_registration_total`) are constructed and wired at the
// composition root in Phase 2 (`OAuthResolver`) and Phase 3
// (`RegisterOAuthClient`) respectively — Phase 1's own tests inject a
// simple no-op fake (docs/plans/plan-oidc-machine-credentials.md Phase 1
// "Observability & rollback").

export interface Counter {
  add(value: number, attributes?: Record<string, string>): void;
}
