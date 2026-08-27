// Unit tests for confluence-base-url-guard.ts (docs/plans/
// plan-complete-wiki.md Phase 5). Two things get tested here, deliberately
// NOT the guard's own DNS/private-range logic (that's `@knowhow/net-guards`'s
// own base-url-guard.test.ts):
//   1. This file's own thin logic — `allowPrivateNetwork` is forwarded to
//      `isAllowedHostInProduction` correctly.
//   2. The WIRING into `ConfluenceWriteClient` — a `plan-review` finding
//      that the guard's own logic was tested but its wiring into every
//      write call wasn't. Asserts the guard is actually invoked (and can
//      actually block) `createPage`/`updatePage`/`findPageByTitle`.

import { describe, expect, it, vi } from "vitest";

import { ConfluenceWriteClient } from "./confluence-write-client.js";
import { isAllowedConfluenceBaseUrlInProduction } from "./confluence-base-url-guard.js";

vi.mock("@knowhow/net-guards", () => ({
  isAllowedHostInProduction: vi.fn(),
}));

import { isAllowedHostInProduction } from "@knowhow/net-guards";

describe("isAllowedConfluenceBaseUrlInProduction", () => {
  it("forwards allowPrivateNetwork: false through to isAllowedHostInProduction by default", async () => {
    vi.mocked(isAllowedHostInProduction).mockResolvedValueOnce(true);
    const guard = isAllowedConfluenceBaseUrlInProduction(false);
    const url = new URL("https://confluence.example.com");

    await guard(url);

    expect(isAllowedHostInProduction).toHaveBeenCalledWith(url, { allowPrivateNetwork: false });
  });

  it("forwards allowPrivateNetwork: true through to isAllowedHostInProduction when configured", async () => {
    vi.mocked(isAllowedHostInProduction).mockResolvedValueOnce(true);
    const guard = isAllowedConfluenceBaseUrlInProduction(true);
    const url = new URL("https://confluence.internal.example.com");

    await guard(url);

    expect(isAllowedHostInProduction).toHaveBeenCalledWith(url, { allowPrivateNetwork: true });
  });
});

describe("ConfluenceWriteClient — the baseUrl guard is actually invoked before every write call", () => {
  function clientWithGuardSpy() {
    const guardCalls: URL[] = [];
    const isAllowedBaseUrl = vi.fn(async (url: URL) => {
      guardCalls.push(url);
      return true;
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "1", version: { number: 1 }, results: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    const writeClient = new ConfluenceWriteClient({
      baseUrl: "https://confluence.example.com",
      apiToken: "token",
      isAllowedBaseUrl,
      timeoutMs: 10_000,
      fetchImpl,
    });
    return { writeClient, isAllowedBaseUrl, fetchImpl, guardCalls };
  }

  it("invokes the guard before findPageByTitle's fetch call", async () => {
    const { writeClient, isAllowedBaseUrl, fetchImpl } = clientWithGuardSpy();
    await writeClient.findPageByTitle("SPACE", "Title");
    expect(isAllowedBaseUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("invokes the guard before createPage's fetch call", async () => {
    const { writeClient, isAllowedBaseUrl, fetchImpl } = clientWithGuardSpy();
    await writeClient.createPage("SPACE", "root", "Title", "<p>hi</p>");
    expect(isAllowedBaseUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("invokes the guard before updatePage's fetch call", async () => {
    const { writeClient, isAllowedBaseUrl, fetchImpl } = clientWithGuardSpy();
    await writeClient.updatePage("page-1", "Title", "<p>hi</p>", 2);
    expect(isAllowedBaseUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks findPageByTitle and never calls fetch when the guard rejects the baseUrl", async () => {
    const fetchImpl = vi.fn();
    const writeClient = new ConfluenceWriteClient({
      baseUrl: "https://confluence.internal.example.com",
      apiToken: "token",
      isAllowedBaseUrl: async () => false,
      timeoutMs: 10_000,
      fetchImpl,
    });
    await expect(writeClient.findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "permanent" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks createPage and never calls fetch when the guard rejects the baseUrl", async () => {
    const fetchImpl = vi.fn();
    const writeClient = new ConfluenceWriteClient({
      baseUrl: "https://confluence.internal.example.com",
      apiToken: "token",
      isAllowedBaseUrl: async () => false,
      timeoutMs: 10_000,
      fetchImpl,
    });
    await expect(writeClient.createPage("SPACE", "root", "Title", "<p>hi</p>")).rejects.toMatchObject({ kind: "permanent" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks updatePage and never calls fetch when the guard rejects the baseUrl", async () => {
    const fetchImpl = vi.fn();
    const writeClient = new ConfluenceWriteClient({
      baseUrl: "https://confluence.internal.example.com",
      apiToken: "token",
      isAllowedBaseUrl: async () => false,
      timeoutMs: 10_000,
      fetchImpl,
    });
    await expect(writeClient.updatePage("page-1", "Title", "<p>hi</p>", 2)).rejects.toMatchObject({ kind: "permanent" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("re-checks the guard on every call, not just the first (never cached)", async () => {
    const { writeClient, isAllowedBaseUrl } = clientWithGuardSpy();
    await writeClient.findPageByTitle("SPACE", "Title");
    await writeClient.findPageByTitle("SPACE", "Title Two");
    expect(isAllowedBaseUrl).toHaveBeenCalledTimes(2);
  });
});
