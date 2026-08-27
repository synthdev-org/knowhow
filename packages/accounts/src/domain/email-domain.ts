// docs/plans/plan-sso-delivery.md "Assumptions" — "Domain-match algorithm
// for R10's JIT gate is exact, case-insensitive equality on the substring
// after the last `@` — never a suffix/substring/`endsWith` check." Shared by
// `ResolveLoginMethod` (R7 — extracts the domain to feed the CITEXT lookup)
// and `OidcAuthenticationMethod` (R10 — compares the ID token's asserted
// email domain against the already-fetched `OidcConfig.allowedEmailDomain`
// in application code, not SQL) so both places use the IDENTICAL algorithm.
//
// Deliberately a strict `local@domain` parse (reject zero OR multiple `@`
// characters) rather than `lastIndexOf`/`endsWith` — a naive
// `endsWith(allowedDomain)` or SQL `LIKE '%' || domain` check would let
// `attacker@acme.com.evil.com` (or a sibling domain) JIT-provision into an
// `acme.com` tenant, defeating the one gate spec-sso.md Design Principle 4
// exists to enforce.

/** Returns the lowercased domain substring after a SINGLE `@`, or `null` for
 *  anything that isn't exactly one `@` (zero, or more than one). */
export function extractEmailDomain(email: string): string | null {
  const firstAt = email.indexOf("@");
  const lastAt = email.lastIndexOf("@");
  if (firstAt === -1 || firstAt !== lastAt) {
    return null;
  }
  const domain = email.slice(firstAt + 1);
  return domain.length === 0 ? null : domain.toLowerCase();
}

/** Exact, case-insensitive equality — never `endsWith`/`includes`/`LIKE`. */
export function emailDomainMatches(email: string, allowedDomain: string): boolean {
  const domain = extractEmailDomain(email);
  return domain !== null && domain === allowedDomain.toLowerCase();
}
