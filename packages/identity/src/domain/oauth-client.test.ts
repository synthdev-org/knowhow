// Unit tests for canonicalizeIssuer (docs/plans/plan-oidc-machine-
// credentials.md Phase 1) — pure function, no ports to fake.

import { describe, expect, it } from "vitest";

import { canonicalizeIssuer } from "./oauth-client.js";

describe("canonicalizeIssuer", () => {
  it("treats a bare-root issuer with and without a trailing slash as identical", () => {
    expect(canonicalizeIssuer("https://idp.example.com")).toBe(canonicalizeIssuer("https://idp.example.com/"));
  });

  it("lowercases the scheme and host", () => {
    expect(canonicalizeIssuer("HTTPS://IDP.Example.COM")).toBe("https://idp.example.com");
  });

  it("strips ALL trailing slashes from a non-root path, not just one", () => {
    expect(canonicalizeIssuer("https://idp.example.com/realms/acme//")).toBe(
      "https://idp.example.com/realms/acme",
    );
  });

  it("leaves a non-root path's own content untouched aside from trailing slashes", () => {
    expect(canonicalizeIssuer("https://idp.example.com/realms/acme")).toBe(
      "https://idp.example.com/realms/acme",
    );
  });

  it("preserves an explicit non-default port", () => {
    expect(canonicalizeIssuer("https://idp.example.com:8443/realm")).toBe(
      "https://idp.example.com:8443/realm",
    );
  });

  it("leaves a query string untouched", () => {
    expect(canonicalizeIssuer("https://idp.example.com/realm?tenant=acme")).toBe(
      "https://idp.example.com/realm?tenant=acme",
    );
  });

  it("returns an unparseable issuer unchanged rather than throwing", () => {
    expect(canonicalizeIssuer("not a url")).toBe("not a url");
  });
});
