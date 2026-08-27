// Unit tests for guardedJwksFetch (rule-testing rule 1 — new logic requires
// a unit test in the same change). Moved here from two byte-for-byte
// duplicate implementations (identity/adapters/http/jwks-oauth-token-
// verifier.ts, accounts/adapters/http/oidc-client-http.ts — code-review
// finding). Fakes the `isAllowedHost` port (rule-testing rule 4) and the
// global `fetch` — no real network call.

import { afterEach, describe, expect, it, vi } from "vitest";

import { guardedJwksFetch } from "./jwks-fetch-guard.js";

describe("guardedJwksFetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delegates to the real fetch when isAllowedHost approves the exact JWKS URL", async () => {
    const response = new Response("{}");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const isAllowedHost = vi.fn().mockResolvedValue(true);

    const fetchImpl = guardedJwksFetch(isAllowedHost, "identity");
    const result = await fetchImpl("https://idp.example.com/.well-known/jwks.json");

    expect(result).toBe(response);
    expect(isAllowedHost).toHaveBeenCalledWith(new URL("https://idp.example.com/.well-known/jwks.json"));
    expect(fetchSpy).toHaveBeenCalledWith("https://idp.example.com/.well-known/jwks.json", undefined);
  });

  it("throws, never calling fetch, when isAllowedHost rejects the JWKS URL", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const isAllowedHost = vi.fn().mockResolvedValue(false);

    const fetchImpl = guardedJwksFetch(isAllowedHost, "accounts");

    await expect(fetchImpl("https://169.254.169.254/jwks.json")).rejects.toThrow(
      "accounts: JWKS host not allowed by isAllowedHost",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("throws a prefixed error for an unparseable URL, never calling isAllowedHost or fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const isAllowedHost = vi.fn().mockResolvedValue(true);

    const fetchImpl = guardedJwksFetch(isAllowedHost, "identity");

    await expect(fetchImpl("not a url")).rejects.toThrow("identity: invalid JWKS URL");
    expect(isAllowedHost).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes options through to the real fetch unchanged", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const isAllowedHost = vi.fn().mockResolvedValue(true);
    const options: RequestInit = { method: "GET", redirect: "manual" };

    const fetchImpl = guardedJwksFetch(isAllowedHost, "identity");
    await fetchImpl("https://idp.example.com/jwks.json", options);

    expect(fetchSpy).toHaveBeenCalledWith("https://idp.example.com/jwks.json", options);
  });
});
