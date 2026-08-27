// Shared SSRF re-check wrapper for a JWKS resolver's outbound fetch (jose's
// `[customFetch]` option) — extracted (code-review finding) from two
// byte-for-byte identical implementations: packages/identity/src/adapters/
// http/jwks-oauth-token-verifier.ts's `guardedJwksFetch` and
// packages/accounts/src/adapters/http/oidc-client-http.ts's own private
// copy. See issuer-canonicalize.ts's header comment for why this belongs in
// net-guards/ rather than either module importing the other.
//
// A JWKS client resolver otherwise fetches its `jwks_uri` with the raw
// global `fetch` — no host check at all — relying entirely on the
// incidental invariant that discovery already rejected a `jwks_uri` whose
// origin differs from the issuer's; a correct-today but fragile substitute
// for a direct, independent check. This wrapper re-checks `isAllowedHost`
// against the EXACT JWKS URL about to be requested, immediately before
// delegating to the real `fetch` — never cached from an earlier check.
//
// Typed as a plain `(url, options) => Promise<Response>` rather than
// importing jose's own `FetchImplementation` type — this package has no
// dependency on jose, only on the structural shape jose's `customFetch`
// option expects (a jose `FetchImplementation`'s options argument is a
// strict subtype of `RequestInit`, so the returned function is assignable
// at either call site without a cast).

import type { IsAllowedHost } from "./base-url-guard.js";

export type FetchLike = (url: string, options?: RequestInit) => Promise<Response>;

/** `errorPrefix` lets each caller keep its own existing error-message text
 *  (`"identity: ..."` vs `"accounts: ..."`) rather than forcing both onto
 *  one shared string — the only thing that varied between the two prior
 *  duplicate implementations. `fetchImpl` defaults to the real global
 *  `fetch` but is threadable (code-review finding: this previously always
 *  called the raw global `fetch` regardless of what a caller's own
 *  `fetchImpl` override said, silently breaking the "overridable for tests
 *  only, fully sandboxes network access" contract callers like
 *  JwksOAuthTokenVerifierDeps.fetchImpl document) so a caller that injects a
 *  fake/sandboxed fetch for tests gets it honored here too, not just at its
 *  own discovery call site. */
export function guardedJwksFetch(isAllowedHost: IsAllowedHost, errorPrefix: string, fetchImpl: FetchLike = fetch): FetchLike {
  return async (url, options) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${errorPrefix}: invalid JWKS URL`);
    }
    if (!(await isAllowedHost(parsed))) {
      throw new Error(`${errorPrefix}: JWKS host not allowed by isAllowedHost`);
    }
    return fetchImpl(url, options);
  };
}
