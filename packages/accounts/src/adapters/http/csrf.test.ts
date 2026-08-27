import { describe, expect, it } from "vitest";

import { csrfTokenMatches, CSRF_COOKIE_NAME, mintCsrfToken, serializeCsrfCookie } from "./csrf.js";

describe("mintCsrfToken", () => {
  it("produces a base64url-safe string with no padding characters", () => {
    const token = mintCsrfToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("produces a different token on every call", () => {
    expect(mintCsrfToken()).not.toBe(mintCsrfToken());
  });
});

describe("serializeCsrfCookie", () => {
  it("produces the exact frozen attribute string, with no Max-Age", () => {
    expect(serializeCsrfCookie("token-abc")).toBe(`${CSRF_COOKIE_NAME}=token-abc; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts`);
  });
});

describe("csrfTokenMatches", () => {
  it("matches when cookie and header carry the identical value", () => {
    expect(csrfTokenMatches("abc", "abc")).toBe(true);
  });

  it("rejects a mismatch", () => {
    expect(csrfTokenMatches("abc", "def")).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(csrfTokenMatches("abc", undefined)).toBe(false);
  });

  it("rejects a missing cookie", () => {
    expect(csrfTokenMatches(undefined, "abc")).toBe(false);
  });

  it("rejects when both are missing", () => {
    expect(csrfTokenMatches(undefined, undefined)).toBe(false);
  });

  it("rejects an empty-string cookie value even if the header matches it", () => {
    expect(csrfTokenMatches("", "")).toBe(false);
  });
});
