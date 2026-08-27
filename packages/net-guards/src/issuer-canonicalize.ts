// Shared issuer-string canonicalization for security-relevant issuer-match
// comparisons — extracted (code-review finding) from two byte-for-byte
// identical implementations: packages/identity/src/domain/oauth-client.ts's
// `canonicalizeIssuer` and packages/accounts/src/adapters/http/
// oidc-client-http.ts's own private copy. Both files previously documented
// the duplication as a deliberate "accounts/ and identity/ never share code
// across their module boundary" choice — extracting into this existing
// non-module leaf package (the same crypto/net-guards/lazy-load/framing
// precedent this repo's own CLAUDE.md documents) satisfies that boundary the
// same way `isAllowedHostInProduction` already does: neither module imports
// the other, both import this shared, dependency-free primitive.
//
// Trims ALL trailing slashes and lowercases scheme + host, leaving
// path/query untouched. Returns the input unchanged if it does not even
// parse as a URL — callers downstream (SSRF guard, discovery fetch) already
// reject an unparseable issuer on their own terms; this function's only job
// is normalization, not validation.

import { stripTrailingSlashes } from "@knowhow/text-utils";

export function canonicalizeIssuer(issuer: string): string {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return issuer;
  }

  const scheme = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase();
  const port = url.port ? `:${url.port}` : "";
  // Trailing slashes are stripped with a plain loop rather than a `\/+$`
  // regex — for this SSRF-relevant canonicalization we'd rather have zero
  // regex backtracking risk than argue over whether a single trailing
  // quantifier is provably safe.
  const path = stripTrailingSlashes(url.pathname);

  return `${scheme}//${host}${port}${path}${url.search}`;
}
