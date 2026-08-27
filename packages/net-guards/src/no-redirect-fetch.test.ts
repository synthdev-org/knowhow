// Unit tests for noRedirectFetch (rule-testing rule 1 — new logic requires a
// unit test in the same change). Mocks the global `fetch` — no real network
// call. Mirrors confluence-write-client.test.ts's `opaqueredirect` fixture
// construction, the pattern this file extracts from.

import { afterEach, describe, expect, it, vi } from "vitest";

import { noRedirectFetch, RedirectBlockedError } from "./no-redirect-fetch.js";

describe("noRedirectFetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws RedirectBlockedError on a 3xx response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302 }));

    await expect(noRedirectFetch("https://example.com")).rejects.toMatchObject({
      status: 302,
      kind: "status",
    });
    await expect(noRedirectFetch("https://example.com")).rejects.toBeInstanceOf(RedirectBlockedError);
  });

  it("throws RedirectBlockedError on an opaqueredirect response type", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      // `redirect: "manual"` surfaces a cross-origin redirect as an opaque
      // response with `type: "opaqueredirect"` in real undici/browser
      // fetch — the `Response` constructor rejects a literal `status: 0`,
      // so build a normal response and override just the branched-on
      // property.
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, "type", { value: "opaqueredirect" });
      return response;
    });

    await expect(noRedirectFetch("https://example.com")).rejects.toMatchObject({
      kind: "opaqueredirect",
    });
    await expect(noRedirectFetch("https://example.com")).rejects.toBeInstanceOf(RedirectBlockedError);
  });

  it("passes a normal 2xx response through unmodified", async () => {
    const response = new Response("{}", { status: 200 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

    const result = await noRedirectFetch("https://example.com");

    expect(result).toBe(response);
  });

  it("merges redirect: manual into the passed init", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));

    await noRedirectFetch("https://example.com", { method: "POST" });

    expect(fetchSpy).toHaveBeenCalledWith("https://example.com", { method: "POST", redirect: "manual" });
  });
});
