// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/http). docs/plans/plan-oidc-machine-credentials.md Phase 1,
// PRD Decision 5/6. Consumed by both `OAuthResolver` (resolve-time,
// resolve-time-only `verify`) and `RegisterOAuthClient` (registration-time
// proof-of-possession check, PRD Decision 9 — reuses the exact same
// `verify` method, not a second verification path).

/** The only claim `OAuthResolver`/`RegisterOAuthClient` ever trust out of a
 *  verified token. */
export interface VerifiedOAuthToken {
  subject: string;
}

export interface OAuthTokenVerifier {
  /**
   * Verifies signature, `exp`/`nbf` (30s clock-tolerance, matching the
   * adapter's real-IdP-clock-drift allowance), exact `iss` match, an
   * algorithm allowlist (RS256/ES256 only — rejects `alg: none`/unsigned/
   * HMAC-signed tokens, closing the classic "HMAC-with-the-RSA-public-key"
   * algorithm-confusion attack by construction, since HS256 is never in the
   * allowlist), and a `clientId` match against the token's `azp` claim when
   * present, falling back to `aud` ONLY when `aud` is a single string
   * (never an array — an array-valued `aud` is a shared resource-audience
   * list in every common client-credentials IdP, not a per-client
   * identifier, and cannot safely stand in for one).
   *
   * Returns `null` on ANY failure whatsoever — signature, claims,
   * algorithm, clock, or a genuine adapter-level fault (network/timeout/
   * malformed JWKS response) alike. This method NEVER throws, full stop —
   * `OAuthResolver.resolve()` relies on this being unconditionally true: it
   * has no `try/catch` around this call.
   */
  verify(token: string, issuer: string, clientId: string): Promise<VerifiedOAuthToken | null>;

  /**
   * Read-only claim extraction, NO signature check — used only as an
   * unverified lookup key (Decision 5). Returns `null` for anything that
   * doesn't even parse as a JWT, AND for a structurally valid JWT whose
   * claims don't yield a safe, unambiguous per-client identifier (no
   * string `azp`, and `aud` is absent or an array) — trusting `aud` alone
   * as if it uniquely identified a client would let any caller holding a
   * valid token for a shared resource `aud` register/resolve as a
   * DIFFERENT client's tenant (a cross-client confused-deputy path).
   *
   * `clientId = typeof azp === "string" ? azp : (typeof aud === "string" ?
   * aud : undefined)`; returns `null` when `clientId` is `undefined` — an
   * unregistrable/unresolvable token, not an error.
   */
  decodeUnverified(token: string): { iss: string; clientId: string } | null;
}
