import { randomBytes } from "node:crypto";

import type { IdentityResolver } from "@knowhow/identity";
import { describe, expect, it, vi } from "vitest";

import { McpAuthError } from "../../domain/auth-error.js";
import { authenticateRequest, extractCredential, isJwtShaped } from "./edge.js";

describe("isJwtShaped", () => {
  it("classifies a real 3-segment JWT string as JWT-shaped", () => {
    expect(isJwtShaped("header.payload.signature")).toBe(true);
  });

  it("classifies a base64url api_key token (no dots at all) as not JWT-shaped", () => {
    expect(isJwtShaped("Yt7f3z9pQwK2n8dJvR5xL1mN4bC6eHsT")).toBe(false);
  });

  it("classifies a 2-segment dotted string as not JWT-shaped (too few segments)", () => {
    expect(isJwtShaped("header.payload")).toBe(false);
  });

  it("classifies a 4-segment dotted string as not JWT-shaped (too many segments) — the adversarial dotted non-JWT-shaped case", () => {
    expect(isJwtShaped("a.b.c.d")).toBe(false);
  });

  it("classifies a 3-segment string with an empty middle segment as not JWT-shaped (segments must be non-empty)", () => {
    expect(isJwtShaped("header..signature")).toBe(false);
  });

  it("classifies a 3-segment string with a trailing empty segment as not JWT-shaped", () => {
    expect(isJwtShaped("header.payload.")).toBe(false);
  });

  it("classifies a 3-segment string with a leading empty segment as not JWT-shaped", () => {
    expect(isJwtShaped(".payload.signature")).toBe(false);
  });

  it("classifies the empty string as not JWT-shaped", () => {
    expect(isJwtShaped("")).toBe(false);
  });

  // Code-review finding: isJwtShaped's safety rests entirely on the
  // external, unenforced invariant that api_key generation
  // (pg-api-key-issuer.ts) never produces a "."-containing token — this
  // discriminator has no compile-time or runtime tie to that generator, only
  // this regression test. `randomBytes(...).toString("base64url")` is the
  // EXACT call that file makes; run here directly (never re-imported from
  // identity/'s Postgres adapter, which would pull a DB dependency into
  // mcp-server's unit tests) so a future change to that generation call
  // would need to also break this assertion to slip through unnoticed.
  // base64url's alphabet (RFC 4648 §5: A-Za-z0-9-_) structurally excludes
  // "." — this asserts that guarantee holds for Node's own implementation
  // across many samples and lengths, not just one hardcoded example string.
  it("never classifies a real base64url-encoded api_key token as JWT-shaped, across many random samples and lengths", () => {
    for (const byteLength of [16, 24, 32, 48, 64]) {
      for (let i = 0; i < 20; i++) {
        const token = randomBytes(byteLength).toString("base64url");
        expect(token).not.toContain(".");
        expect(isJwtShaped(token)).toBe(false);
      }
    }
  });
});

describe("extractCredential", () => {
  it("parses a Bearer authorization header carrying a non-JWT-shaped token into an api_key Credential", () => {
    expect(extractCredential({ authorization: "Bearer tok-123" })).toEqual({ kind: "api_key", token: "tok-123" });
  });

  it("parses a Bearer authorization header carrying a JWT-shaped token into an oauth Credential", () => {
    expect(extractCredential({ authorization: "Bearer header.payload.signature" })).toEqual({
      kind: "oauth",
      token: "header.payload.signature",
    });
  });

  it("classifies a knk_ token as agent_note_key, ahead of the JWT discriminator", () => {
    expect(extractCredential({ authorization: "Bearer knk_abc-123_x" })).toEqual({ kind: "agent_note_key", token: "knk_abc-123_x" });
    expect(extractCredential({ authorization: "Bearer knk_a.b.c" })).toEqual({ kind: "agent_note_key", token: "knk_a.b.c" });
  });

  it("does not treat a token merely containing knk_ as an agent key", () => {
    expect(extractCredential({ authorization: "Bearer xknk_abc" })).toEqual({ kind: "api_key", token: "xknk_abc" });
  });

  it("parses a Bearer authorization header carrying an adversarial dotted-but-not-JWT-shaped token into an api_key Credential, not oauth", () => {
    expect(extractCredential({ authorization: "Bearer a.b.c.d" })).toEqual({ kind: "api_key", token: "a.b.c.d" });
  });

  it("returns undefined for a missing header", () => {
    expect(extractCredential({})).toBeUndefined();
  });

  it("returns undefined when the authorization header is an empty array (no value present)", () => {
    expect(extractCredential({ authorization: [] })).toBeUndefined();
  });

  it("returns undefined for a non-Bearer scheme", () => {
    expect(extractCredential({ authorization: "Basic xyz" })).toBeUndefined();
  });

  it("returns undefined when 'Bearer' appears mid-string instead of at the start (anchored match, not a substring search)", () => {
    expect(extractCredential({ authorization: "xxxBearer tok123" })).toBeUndefined();
  });

  it("returns undefined when the token is followed by a trailing newline (anchored to end of string, not just a prefix match)", () => {
    expect(extractCredential({ authorization: "Bearer tok\n" })).toBeUndefined();
  });

  it("consumes all whitespace between 'Bearer' and the token, not just a single character", () => {
    expect(extractCredential({ authorization: "Bearer  tok" })).toEqual({ kind: "api_key", token: "tok" });
  });
});

describe("authenticateRequest", () => {
  it("resolves a Principal for a valid credential, calling the identity resolver exactly once", async () => {
    const principal = { tenantId: "t1", accessLevel: "internal" as const, subject: "key-1" };
    const resolve = vi.fn(async () => ({ ok: true as const, principal }));
    const fakeResolver: IdentityResolver = { resolve };

    const result = await authenticateRequest({ authorization: "Bearer tok" }, fakeResolver);

    expect(result).toBe(principal);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ kind: "api_key", token: "tok" });
  });

  it("throws McpAuthError('unauthenticated') for a missing Authorization header, without calling the resolver", async () => {
    const resolve = vi.fn();
    await expect(authenticateRequest({}, { resolve })).rejects.toThrow(McpAuthError);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("throws McpAuthError for a resolver rejection", async () => {
    const fakeResolver: IdentityResolver = { resolve: async () => ({ ok: false, reason: "unauthenticated" }) };
    await expect(authenticateRequest({ authorization: "Bearer bad" }, fakeResolver)).rejects.toMatchObject({
      reason: "unauthenticated",
    });
  });
});
