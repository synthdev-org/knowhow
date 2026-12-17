// Dedicated unit coverage for extractEmailDomain/emailDomainMatches
// (docs/rules/rule-testing.md rule 1 — "new logic requires a unit test in
// the same change ... no exceptions for small functions with a branch or
// invariant"). Previously exercised only indirectly through
// oidc-authentication-method.test.ts / resolve-login-method.test.ts; this
// file asserts the algorithm itself directly, including the exact edge
// cases those two call sites don't each independently cover.

import { describe, expect, it } from "vitest";

import { ValidationError } from "./errors.js";
import { claimableEmailDomain, emailDomainMatches, extractEmailDomain, isPublicMailDomain, normalizeEmailDomain } from "./email-domain.js";

describe("extractEmailDomain", () => {
  it("returns the lowercased substring after a single '@'", () => {
    expect(extractEmailDomain("user@Acme.com")).toBe("acme.com");
  });

  it("returns null for an email with zero '@' characters", () => {
    expect(extractEmailDomain("not-an-email")).toBeNull();
  });

  it("returns null for an email with more than one '@' character", () => {
    // The exact anti-spoofing case this module exists to close — a naive
    // `lastIndexOf('@')`-only parse would still extract "acme.com" here.
    expect(extractEmailDomain("attacker@acme.com@evil.com")).toBeNull();
  });

  it("still extracts the domain when the local part is empty (leading '@') — only the '@'-count and domain-emptiness are guarded", () => {
    expect(extractEmailDomain("@acme.com")).toBe("acme.com");
  });

  it("returns null when the domain part is empty (trailing '@')", () => {
    expect(extractEmailDomain("user@")).toBeNull();
  });

  it("does not treat a subdomain suffix as a match target on its own — extraction is exact, not suffix-based", () => {
    // attacker@acme.com.evil.com — the domain substring after the ONE '@'
    // is "acme.com.evil.com" in full, never truncated to "acme.com".
    expect(extractEmailDomain("attacker@acme.com.evil.com")).toBe("acme.com.evil.com");
  });
});

describe("emailDomainMatches", () => {
  it("matches when the email's domain equals the allowed domain, case-insensitively on both sides", () => {
    expect(emailDomainMatches("user@Acme.com", "ACME.COM")).toBe(true);
  });

  it("rejects the attacker@acme.com.evil.com suffix-spoofing case against an acme.com allow-list", () => {
    // Design Principle 4 / the plan's own named attack: a naive
    // endsWith/suffix/LIKE check would let this through.
    expect(emailDomainMatches("attacker@acme.com.evil.com", "acme.com")).toBe(false);
  });

  it("rejects an ordinary non-matching domain", () => {
    expect(emailDomainMatches("user@other.com", "acme.com")).toBe(false);
  });

  it("rejects an email with multiple '@' characters even if a substring would otherwise match", () => {
    expect(emailDomainMatches("attacker@acme.com@evil.com", "acme.com")).toBe(false);
  });

  it("rejects an email with no '@' character", () => {
    expect(emailDomainMatches("not-an-email", "acme.com")).toBe(false);
  });
});

describe("normalizeEmailDomain", () => {
  it("trims, lowercases and strips the trailing dot", () => {
    expect(normalizeEmailDomain("  Acme.COM. ")).toBe("acme.com");
  });

  it.each(["user@acme.com", "localhost", "com.", ""])("rejects %j as not a domain", (input) => {
    expect(normalizeEmailDomain(input)).toBeNull();
  });
});

describe("isPublicMailDomain", () => {
  it.each(["gmail.com", " Outlook.COM.", "proton.me"])("recognises %j as public", (domain) => {
    expect(isPublicMailDomain(domain)).toBe(true);
  });

  it("does not treat a company domain or a lookalike as public", () => {
    expect(isPublicMailDomain("acme.com")).toBe(false);
    expect(isPublicMailDomain("gmail.com.acme.com")).toBe(false);
  });
});

describe("claimableEmailDomain", () => {
  it("returns the stored form of a company domain", () => {
    expect(claimableEmailDomain("Acme.com.")).toBe("acme.com");
  });

  it.each(["gmail.com", "not-a-domain"])("refuses %j, naming the field", (input) => {
    expect(() => claimableEmailDomain(input)).toThrow(ValidationError);
    expect(() => claimableEmailDomain(input)).toThrow(/allowedEmailDomain/);
  });
});

describe("normalizeEmailDomain rejects what is not a bare domain", () => {
  it.each(["https://acme.com", "acme.com/", "acme .com", ".acme.com", "acme.com:443"])("%s", (input) => {
    expect(normalizeEmailDomain(input)).toBeNull();
  });
});
