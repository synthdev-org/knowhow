import { describe, expect, it } from "vitest";

import { parseCookieValue, serializeClearedSessionCookie, serializeSessionCookie, SESSION_COOKIE_NAME } from "./session-cookie.js";

describe("serializeSessionCookie", () => {
  it("produces the exact frozen attribute string with Max-Age in whole seconds", () => {
    expect(serializeSessionCookie("raw-token-123", 3_600_000)).toBe(
      "knowhow_session=raw-token-123; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=3600",
    );
  });

  it("floors a sub-second-remainder TTL rather than rounding up", () => {
    expect(serializeSessionCookie("t", 1_999)).toBe("knowhow_session=t; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=1");
  });
});

describe("serializeClearedSessionCookie", () => {
  it("produces Max-Age=0 with an empty value and the same attributes", () => {
    expect(serializeClearedSessionCookie()).toBe("knowhow_session=; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=0");
  });
});

describe("parseCookieValue", () => {
  it("round-trips a value serialized by serializeSessionCookie", () => {
    const setCookieHeader = serializeSessionCookie("raw-token-123", 3_600_000);
    const cookiePair = setCookieHeader.split(";")[0]!; // strip attributes — a real Cookie request header carries no attributes
    expect(parseCookieValue(cookiePair, SESSION_COOKIE_NAME)).toBe("raw-token-123");
  });

  it("finds the named cookie among several", () => {
    expect(parseCookieValue("a=1; knowhow_session=abc123; b=2", SESSION_COOKIE_NAME)).toBe("abc123");
  });

  it("returns undefined when the named cookie is absent", () => {
    expect(parseCookieValue("a=1; b=2", SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it("returns undefined for an undefined header", () => {
    expect(parseCookieValue(undefined, SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it("returns undefined for an empty header", () => {
    expect(parseCookieValue("", SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it("reads a different cookie name (e.g. the CSRF cookie) generically", () => {
    expect(parseCookieValue("knowhow_csrf=xyz", "knowhow_csrf")).toBe("xyz");
  });
});
