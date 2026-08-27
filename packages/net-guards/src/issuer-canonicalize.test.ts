// Unit tests for canonicalizeIssuer (rule-testing rule 1 — new logic
// requires a unit test in the same change). Moved here from two
// byte-for-byte duplicate implementations (identity/domain/oauth-client.ts,
// accounts/adapters/http/oidc-client-http.ts — code-review finding); the
// cases below cover the same normalization behavior both call sites relied
// on.

import { describe, expect, it } from "vitest";

import { canonicalizeIssuer } from "./issuer-canonicalize.js";

describe("canonicalizeIssuer", () => {
  it("strips a single trailing slash", () => {
    expect(canonicalizeIssuer("https://idp.example.com/")).toBe("https://idp.example.com");
  });

  it("strips multiple trailing slashes", () => {
    expect(canonicalizeIssuer("https://idp.example.com///")).toBe("https://idp.example.com");
  });

  it("lowercases the scheme and host", () => {
    expect(canonicalizeIssuer("HTTPS://IdP.Example.COM")).toBe("https://idp.example.com");
  });

  it("leaves an explicit non-default port intact", () => {
    expect(canonicalizeIssuer("https://idp.example.com:8443/")).toBe("https://idp.example.com:8443");
  });

  it("leaves path and query untouched (only trailing slashes on the path are trimmed)", () => {
    expect(canonicalizeIssuer("https://idp.example.com/tenant/a?x=1")).toBe("https://idp.example.com/tenant/a?x=1");
  });

  it("returns the input unchanged when it does not parse as a URL", () => {
    expect(canonicalizeIssuer("not a url")).toBe("not a url");
  });

  it("is idempotent — canonicalizing an already-canonical issuer returns it unchanged", () => {
    const canonical = canonicalizeIssuer("https://idp.example.com/tenant");
    expect(canonicalizeIssuer(canonical)).toBe(canonical);
  });
});
