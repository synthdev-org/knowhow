import { afterEach, describe, expect, it, vi } from "vitest";

import { createConfluenceGuard, HostNotAllowedError } from "./guarded-fetch.js";

afterEach(() => vi.unstubAllGlobals());

describe("createConfluenceGuard", () => {
  it.each(["https://127.0.0.1/", "https://10.0.0.5/x", "https://169.254.169.254/latest", "https://[::1]/", "http://example.com/"])("refuses %s before any request is made", async (url) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(createConfluenceGuard({ allowPrivateNetwork: false }).guardedFetch(url)).rejects.toBeInstanceOf(HostNotAllowedError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("link-local and metadata stay blocked with the private-network flag, while a private address is allowed", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    const guard = createConfluenceGuard({ allowPrivateNetwork: true });
    await expect(guard.guardedFetch("https://169.254.169.254/latest")).rejects.toBeInstanceOf(HostNotAllowedError);
    expect(await (await guard.guardedFetch("https://10.0.0.5/wiki")).text()).toBe("ok");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not follow a redirect, even to a public host", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    await expect(createConfluenceGuard({ allowPrivateNetwork: true }).guardedFetch("https://10.0.0.5/wiki")).rejects.toMatchObject({ name: "RedirectBlockedError" });
  });

  it("fails the body read once it passes the cap", async () => {
    vi.stubGlobal("fetch", async () => new Response("x".repeat(100)));
    const response = await createConfluenceGuard({ allowPrivateNetwork: true }, 10).guardedFetch("https://10.0.0.5/wiki");
    await expect(response.text()).rejects.toThrow(/too large/);
  });

  it("isAllowedHost agrees with the fetch", async () => {
    const guard = createConfluenceGuard({ allowPrivateNetwork: false });
    expect(await guard.isAllowedHost(new URL("https://127.0.0.1/"))).toBe(false);
  });
});
