// Unit tests for confluence-write-client.ts against an injected fake
// `fetch` (docs/plans/plan-complete-wiki.md Phase 5) — no real network I/O.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfluenceWriteClient, type FetchImpl } from "./confluence-write-client.js";

const ALWAYS_ALLOWED = async () => true;
const ALWAYS_DENIED = async () => false;

function jsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extraHeaders } });
}

function client(overrides: { fetchImpl: FetchImpl; timeoutMs?: number; apiToken?: string; baseUrl?: string }): ConfluenceWriteClient {
  return new ConfluenceWriteClient({
    baseUrl: overrides.baseUrl ?? "https://confluence.example.com",
    apiToken: overrides.apiToken ?? "super-secret-token",
    isAllowedBaseUrl: ALWAYS_ALLOWED,
    timeoutMs: overrides.timeoutMs ?? 10_000,
    fetchImpl: overrides.fetchImpl,
  });
}

describe("ConfluenceWriteClient — happy paths", () => {
  it("findPageByTitle returns null when no page matches", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { results: [] }));
    const result = await client({ fetchImpl }).findPageByTitle("SPACE", "Missing Page");
    expect(result).toBeNull();
  });

  it("findPageByTitle returns the first matching page's id and version", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe("/rest/api/content");
      expect(parsed.searchParams.get("spaceKey")).toBe("SPACE");
      expect(parsed.searchParams.get("title")).toBe("Existing Page");
      return jsonResponse(200, { results: [{ id: "123", version: { number: 4 } }] });
    });
    const result = await client({ fetchImpl }).findPageByTitle("SPACE", "Existing Page");
    expect(result).toEqual({ id: "123", version: 4 });
  });

  it("createPage POSTs the storage-format body and returns the created page's id/version", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      const body = JSON.parse(init?.body as string);
      expect(body).toEqual({
        type: "page",
        title: "New Page",
        space: { key: "SPACE" },
        ancestors: [{ id: "root-1" }],
        body: { storage: { value: "<p>hi</p>", representation: "storage" } },
      });
      return jsonResponse(200, { id: "456", version: { number: 1 } });
    });
    const result = await client({ fetchImpl }).createPage("SPACE", "root-1", "New Page", "<p>hi</p>");
    expect(result).toEqual({ id: "456", version: 1 });
  });

  it("updatePage PUTs the storage-format body with the given version and returns the updated version", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("PUT");
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe("/rest/api/content/789");
      const body = JSON.parse(init?.body as string);
      expect(body).toEqual({
        id: "789",
        type: "page",
        title: "Updated Title",
        version: { number: 5 },
        body: { storage: { value: "<p>updated</p>", representation: "storage" } },
      });
      return jsonResponse(200, { id: "789", version: { number: 6 } });
    });
    const result = await client({ fetchImpl }).updatePage("789", "Updated Title", "<p>updated</p>", 5);
    expect(result).toEqual({ id: "789", version: 6 });
  });

  it("sends the bearer token as the Authorization header", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer super-secret-token");
      return jsonResponse(200, { results: [] });
    });
    await client({ fetchImpl, apiToken: "super-secret-token" }).findPageByTitle("SPACE", "Title");
  });
});

describe("ConfluenceWriteClient — HTTP error classification (mirrors classify-error.test.ts's own cases)", () => {
  it.each([
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limited"],
    [500, "transient"],
    [503, "transient"],
    [409, "version_conflict"],
    [400, "permanent"],
  ] as const)("classifies HTTP %d as kind %s", async (status, expectedKind) => {
    const fetchImpl = vi.fn(async () => new Response(null, { status }));
    await expect(client({ fetchImpl }).findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: expectedKind });
  });

  it("carries the numeric Retry-After value for a 429", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "30" } }));
    await expect(client({ fetchImpl }).findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "rate_limited", message: expect.stringContaining("30s") });
  });
});

describe("ConfluenceWriteClient — redirects are hard failures, never followed", () => {
  it("rejects a 302 redirect response rather than following it", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }));
    await expect(client({ fetchImpl }).findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "permanent" });
  });

  it("requests redirect: manual on every call", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return jsonResponse(200, { results: [] });
    });
    await client({ fetchImpl }).findPageByTitle("SPACE", "Title");
  });

  it("treats an opaqueredirect fetch response type as a hard failure too", async () => {
    const fetchImpl = vi.fn(async () => {
      // A cross-origin `redirect: "manual"` fetch surfaces as an opaque
      // response with `type: "opaqueredirect"` and `status: 0` in a real
      // browser/undici fetch — the `Response` constructor itself rejects a
      // literal `status: 0`, so build a normal 200 response and override
      // just the property this class actually branches on.
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, "type", { value: "opaqueredirect" });
      return response;
    });
    await expect(client({ fetchImpl }).findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "permanent" });
  });
});

describe("ConfluenceWriteClient — request timeout (fake clock, no real sleep)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a call that exceeds the configured timeout rather than leaving it hanging", async () => {
    const fetchImpl: FetchImpl = vi.fn((_url, init) => {
      const signal = (init as RequestInit | undefined)?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }) as unknown as FetchImpl;

    const pending = client({ fetchImpl, timeoutMs: 5_000 }).findPageByTitle("SPACE", "Title");
    // Attach a rejection handler synchronously so Node doesn't flag this
    // as an unhandled rejection while the timer below is still pending.
    const assertion = expect(pending).rejects.toMatchObject({ kind: "transient" });

    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
  });
});

describe("ConfluenceWriteClient — network failures classify as transient", () => {
  it("classifies a raw fetch rejection (DNS failure, connection refused, ...) as transient", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(client({ fetchImpl }).findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "transient" });
  });
});

describe("ConfluenceWriteClient — the baseUrl guard is re-checked before every call", () => {
  it("blocks the call and never invokes fetch when isAllowedBaseUrl rejects the baseUrl", async () => {
    const fetchImpl = vi.fn();
    const guardedClient = new ConfluenceWriteClient({
      baseUrl: "https://confluence.example.com",
      apiToken: "token",
      isAllowedBaseUrl: ALWAYS_DENIED,
      timeoutMs: 10_000,
      fetchImpl,
    });

    await expect(guardedClient.findPageByTitle("SPACE", "Title")).rejects.toMatchObject({ kind: "permanent" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("ConfluenceWriteClient — baseUrl with a context path is preserved, not dropped", () => {
  it("appends the API path onto a baseUrl that already has a path segment (e.g. Confluence Cloud's /wiki base)", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const parsed = new URL(url as string);
      expect(parsed.origin).toBe("https://acme.atlassian.net");
      expect(parsed.pathname).toBe("/wiki/rest/api/content");
      return jsonResponse(200, { results: [] });
    });

    await client({ fetchImpl, baseUrl: "https://acme.atlassian.net/wiki" }).findPageByTitle("SPACE", "Title");
  });

  it("appends the API path onto a baseUrl with a context path and a trailing slash", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe("/wiki/rest/api/content/789");
      return jsonResponse(200, { id: "789", version: { number: 6 } });
    });

    await client({ fetchImpl, baseUrl: "https://acme.atlassian.net/wiki/" }).updatePage("789", "Title", "<p>x</p>", 5);
  });

  it("still resolves a bare-origin baseUrl (no path) to just the API path, unchanged from before", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe("/rest/api/content");
      return jsonResponse(200, { results: [] });
    });

    await client({ fetchImpl, baseUrl: "https://confluence.example.com" }).findPageByTitle("SPACE", "Title");
  });
});

describe("ConfluenceWriteClient — never logs the token", () => {
  it("a simulated 401/403 failure's resulting message never contains the Authorization header value or a raw response body", async () => {
    const secretToken = "sk-super-secret-do-not-leak-12345";
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ message: "invalid token sk-super-secret-do-not-leak-12345 rejected" }), { status: 401 }));

    let caught: unknown;
    try {
      await client({ fetchImpl, apiToken: secretToken }).findPageByTitle("SPACE", "Title");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(secretToken);
    expect(message).not.toContain("Authorization");
    expect(message).not.toContain("Bearer");
    expect(message).not.toContain("invalid token");
  });
});

describe("ConfluenceWriteClient — the fetched host is the checked host", () => {
  it.each(["//127.0.0.1:8443/x", "/\\127.0.0.1:8443/x"])("keeps a base path starting %s on the base URL's host", async (path) => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL) => jsonResponse(200, { results: [] }));

    await client({ fetchImpl, baseUrl: `https://confluence.example.com${path}` }).findPageByTitle("SPACE", "Page");

    expect(new URL(String(fetchImpl.mock.calls[0]![0])).host).toBe("confluence.example.com");
  });
});
