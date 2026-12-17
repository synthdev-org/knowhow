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

import { ValidationError } from "./errors.js";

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

/** Stored form of an admin-typed allowed domain: trimmed, lowercased, no
 *  trailing dot. `null` when it is not a domain (has an `@`, whitespace, `/`,
 *  `:` or a leading dot, or no dot at all). */
export function normalizeEmailDomain(input: string): string | null {
  const domain = input.trim().toLowerCase().replace(/\.+$/, "");
  return /[@\s/:]|^\./.test(domain) || !domain.includes(".") ? null : domain;
}

// shortcut: a fixed list, not the public suffix list; DNS TXT ownership proof replaces it.
const PUBLIC_MAIL_DOMAINS: ReadonlySet<string> = new Set(
  ("gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com icloud.com me.com " +
    "aol.com proton.me protonmail.com gmx.com mail.com zoho.com yandex.com").split(" "),
);

/** A mail provider anyone can register at, so no tenant may claim it. */
export function isPublicMailDomain(domain: string): boolean {
  const normalized = normalizeEmailDomain(domain);
  return normalized !== null && PUBLIC_MAIL_DOMAINS.has(normalized);
}

/** The domain a tenant may claim, in stored form; throws for anything else. */
export function claimableEmailDomain(input: string): string {
  const domain = normalizeEmailDomain(input);
  if (domain === null) {
    throw new ValidationError("allowedEmailDomain", "not an email domain");
  }
  if (isPublicMailDomain(domain)) {
    throw new ValidationError("allowedEmailDomain", "public mail providers cannot be claimed");
  }
  return domain;
}
