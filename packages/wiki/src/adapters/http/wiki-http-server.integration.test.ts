// The ONE integration test wiki/adapters/http owns (rule-testing rule 7 —
// "one per adapter... do not re-test business logic here"), mirroring
// mcp-http-server.integration.test.ts EXACTLY (wiki-http-server.ts's own
// header comment: "follows its structure line for line"): a real
// `node:http` socket, real `fetch()` round-trips, every routing/auth/
// rate-limit branch this factory owns. `WikiContent`'s three use cases,
// `StructureStore`, `WikiIngressStore`, and `IdentityResolver` are all faked
// — this test is about TRANSPORT + ROUTING wiring, not re-testing
// wiki/app's, wiki/adapters/postgres's, or identity/'s own logic (already
// covered by their own suites).
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import type { IdentityResolver, WikiIngressRecord, WikiIngressStore } from "@knowhow/identity";
import type { LicenseStatus, LicenseStatusProvider } from "@knowhow/licensing";
import { InvalidCursorError } from "@knowhow/search";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createWikiServer } from "./wiki-http-server.js";
import { MAX_ANSWER_QUERY_LENGTH, MAX_SEARCH_QUERY_LENGTH } from "./json-api.js";
import { TokenBucketRateLimiter } from "./rate-limiter.js";
import type { RateLimiter, WikiServerDeps } from "./ports.js";
import type { AnswerResult, PageContent, StructureTree } from "../../domain/dtos.js";
import type { StructureStore } from "../../domain/ports.js";
import { PageNotFoundError } from "../../app/errors.js";

const VALID_INGRESS_KEY = "acme-ingress";
const TENANT_ID = "acme";

const notImplemented = (): never => {
  throw new Error("not implemented in this fake");
};

function fakeStructureStore(overrides: Partial<StructureStore> = {}): StructureStore {
  return {
    getTenantConfig: async () => ({ tenantId: TENANT_ID, accessLevel: "internal", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }),
    upsertTenantConfig: notImplemented,
    activateTenant: notImplemented,
    getPage: notImplemented,
    listPages: notImplemented,
    upsertPage: notImplemented,
    getRedirect: async () => null,
    writeRedirect: notImplemented,
    createProposal: notImplemented,
    listPendingProposals: notImplemented,
    getProposal: notImplemented,
    approveStructureChange: notImplemented,
    rejectStructureChange: notImplemented,
    writeObservation: notImplemented,
    listObservations: notImplemented,
    ...overrides,
  };
}

function fakeWikiIngressStore(overrides: Partial<Record<string, WikiIngressRecord | null>> = {}): WikiIngressStore {
  const records: Record<string, WikiIngressRecord | null> = {
    [VALID_INGRESS_KEY]: { tenantId: TENANT_ID, secretHash: null, status: "active" },
    ...overrides,
  };
  return {
    findByIngressKey: async (key) => records[key] ?? null,
  };
}

function fakeIdentityResolver(overrides: Partial<IdentityResolver> = {}): IdentityResolver {
  return {
    resolve: async () => ({ ok: true, principal: { tenantId: TENANT_ID, accessLevel: "internal", subject: "wiki-ingress:acme" } }),
    ...overrides,
  };
}

function fakeLicenseStatusProvider(status: LicenseStatus | (() => Promise<LicenseStatus>) = { state: "valid" }): LicenseStatusProvider {
  return {
    getStatus: async () => (typeof status === "function" ? status() : status),
  };
}

const DEFAULT_PAGE: PageContent = {
  ref: "wikipage:1",
  slug: "hello",
  title: "Hello Page",
  body: "# Hello\nSome body text.",
  citations: [],
  memberEntities: [],
  breadcrumbs: [],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const EMPTY_STRUCTURE_TREE: StructureTree = { nodes: [] };

const DEFAULT_ANSWER_RESULT: AnswerResult = { status: "no_results" };

function buildDeps(overrides: Partial<WikiServerDeps> = {}): WikiServerDeps {
  return {
    getPage: { execute: async () => DEFAULT_PAGE },
    getStructureTree: { execute: async () => EMPTY_STRUCTURE_TREE },
    search: { execute: async () => ({ results: [] }) },
    answer: { execute: async () => DEFAULT_ANSWER_RESULT },
    structureStore: fakeStructureStore(),
    wikiIngressStore: fakeWikiIngressStore(),
    identityResolver: fakeIdentityResolver(),
    licenseStatusProvider: fakeLicenseStatusProvider(),
    rateLimiter: { tryConsume: () => true },
    answerRateLimiter: { tryConsume: () => true },
    answerSynthesisEnabled: true,
    ...overrides,
  };
}

async function startServer(deps: WikiServerDeps, options: { readinessCheck?: () => Promise<boolean> } = {}) {
  const { server, close } = createWikiServer(deps, options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  return { baseURL, close };
}

function authedGet(baseURL: URL, path: string, init: RequestInit = {}) {
  return fetch(new URL(path, baseURL), {
    ...init,
    headers: { "x-wiki-ingress-key": VALID_INGRESS_KEY, ...(init.headers ?? {}) },
  });
}

/** Node's raw http client, unlike `fetch`, allows sending a `Host` header
 * that differs from the actual TCP destination — needed to exercise
 * `extractIngressCredentialParts`'s "no source produced a credential" case
 * without the numeric-IPv4-looks-like-a-3-label-subdomain coincidence that
 * `fetch`-to-127.0.0.1 always trips. */
function rawGetWithHost(baseURL: URL, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: baseURL.hostname, port: baseURL.port, path, method: "GET", headers: { host } }, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("createWikiServer — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("GET /health returns 200 whenever the process is up, with no auth required", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/health", server.baseURL));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("GET /ready returns 200 once the injected readiness check reports true", async () => {
    const server = await startServer(buildDeps(), { readinessCheck: () => Promise.resolve(true) });
    close = server.close;

    const response = await fetch(new URL("/ready", server.baseURL));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ready: true });
  });

  it("GET /ready returns 503 when the injected readiness check reports false", async () => {
    const server = await startServer(buildDeps(), { readinessCheck: () => Promise.resolve(false) });
    close = server.close;

    const response = await fetch(new URL("/ready", server.baseURL));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ready: false });
  });

  it("GET /ready returns 503 when the injected readiness check rejects", async () => {
    const server = await startServer(buildDeps(), { readinessCheck: () => Promise.reject(new Error("dependency probe failed")) });
    close = server.close;

    const response = await fetch(new URL("/ready", server.baseURL));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ready: false });
  });

  it("GET /ready defaults to always-ready when no readinessCheck is supplied", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/ready", server.baseURL));

    expect(response.status).toBe(200);
  });

  it("returns 404 for any path not under /wiki", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/not-wiki-at-all", server.baseURL));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("rate-limits a /wiki request BEFORE any authentication or WikiContent call", async () => {
    const getPage = { execute: vi.fn(async () => DEFAULT_PAGE) };
    const server = await startServer(buildDeps({ getPage, rateLimiter: { tryConsume: () => false } }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/page/hello");

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "rate_limited" });
    expect(getPage.execute).not.toHaveBeenCalled();
  });

  it("rate-limits an unauthenticated request keyed by remote address when no ingress credential is present", async () => {
    const server = await startServer(buildDeps({ rateLimiter: { tryConsume: () => false } }));
    close = server.close;

    // No x-wiki-ingress-key header, no query param, host has too few labels
    // for the subdomain heuristic — rateLimitKey() falls back to the socket
    // remote address, and the request is still bounded (never let an
    // unauthenticated flood skip rate limiting).
    const response = await fetch(new URL("/wiki/api/structure", server.baseURL));

    expect(response.status).toBe(429);
  });

  it("returns 401 when no ingress credential can be extracted from the request at all", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/wiki/api/structure", server.baseURL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 401 when the ingress key does not resolve to any WikiIngressRecord", async () => {
    const server = await startServer(buildDeps({ wikiIngressStore: fakeWikiIngressStore({ [VALID_INGRESS_KEY]: null }) }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(401);
  });

  it("returns 401 when the resolved WikiIngressRecord is revoked", async () => {
    const server = await startServer(
      buildDeps({ wikiIngressStore: fakeWikiIngressStore({ [VALID_INGRESS_KEY]: { tenantId: TENANT_ID, secretHash: null, status: "revoked" } }) }),
    );
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(401);
  });

  it("returns 403 tenant_unusable when the ingress tenant has no wiki.tenant_config row", async () => {
    const server = await startServer(buildDeps({ structureStore: fakeStructureStore({ getTenantConfig: async () => null }) }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "tenant_unusable" });
  });

  it("returns 403 go_live_pending when the tenant has not passed the go-live gate", async () => {
    const server = await startServer(
      buildDeps({
        structureStore: fakeStructureStore({
          getTenantConfig: async () => ({ tenantId: TENANT_ID, accessLevel: "internal", status: "go-live-pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }),
        }),
      }),
    );
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "go_live_pending" });
  });

  it("returns 401 when identityResolver.resolve reports unauthenticated after a valid ingress lookup", async () => {
    const server = await startServer(buildDeps({ identityResolver: fakeIdentityResolver({ resolve: async () => ({ ok: false, reason: "unauthenticated" }) }) }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(401);
  });

  it("returns 403 when identityResolver.resolve reports tenant_unusable after a valid ingress lookup", async () => {
    const server = await startServer(buildDeps({ identityResolver: fakeIdentityResolver({ resolve: async () => ({ ok: false, reason: "tenant_unusable" }) }) }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(403);
  });

  it("resolves the ingress credential from a query param when no header is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const url = new URL("/wiki/api/structure", server.baseURL);
    url.searchParams.set("ingress_key", VALID_INGRESS_KEY);
    const response = await fetch(url);

    expect(response.status).toBe(200);
  });

  it("GET /wiki/api/page/{slug} returns the page as JSON on a hit", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/page/hello");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(DEFAULT_PAGE);
  });

  it("GET /wiki/api/page/{slug} 302-redirects to the new slug when the old slug has a live redirect", async () => {
    const getPage = { execute: vi.fn(async () => { throw new PageNotFoundError("old-slug"); }) };
    const server = await startServer(
      buildDeps({ getPage, structureStore: fakeStructureStore({ getRedirect: async () => ({ id: "r1", tenantId: TENANT_ID, oldSlug: "old-slug", newSlug: "new-slug", retiredAt: "2026-01-01T00:00:00.000Z" }) }) }),
    );
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/page/old-slug", { redirect: "manual" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/wiki/api/page/new-slug");
  });

  it("GET /wiki/api/page/{slug} 302-redirects preserving the query-param credential, so a query-param-authenticated client following the redirect isn't left unauthenticated", async () => {
    const getPage = { execute: vi.fn(async () => { throw new PageNotFoundError("old-slug"); }) };
    const server = await startServer(
      buildDeps({ getPage, structureStore: fakeStructureStore({ getRedirect: async () => ({ id: "r1", tenantId: TENANT_ID, oldSlug: "old-slug", newSlug: "new-slug", retiredAt: "2026-01-01T00:00:00.000Z" }) }) }),
    );
    close = server.close;

    const url = new URL("/wiki/api/page/old-slug", server.baseURL);
    url.searchParams.set("ingress_key", VALID_INGRESS_KEY);
    const response = await fetch(url, { redirect: "manual" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/wiki/api/page/new-slug?ingress_key=${VALID_INGRESS_KEY}`);
  });

  it("GET /wiki/api/page/{slug} returns 404 when the slug has no page and no redirect", async () => {
    const getPage = { execute: async () => { throw new PageNotFoundError("missing"); } };
    const server = await startServer(buildDeps({ getPage }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/page/missing");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("GET /wiki/api/structure returns the structure tree as JSON", async () => {
    const tree: StructureTree = { nodes: [{ slug: "hello", title: "Hello", kind: "entity", children: [] }] };
    const server = await startServer(buildDeps({ getStructureTree: { execute: async () => tree } }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual(tree);
  });

  it("POST /wiki/api/search runs the search and returns results as JSON", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "hello", limit: 10 }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(search.execute).toHaveBeenCalledWith("hello", expect.objectContaining({ tenantId: TENANT_ID }), { limit: 10, cursor: undefined, includeRelated: undefined });
  });

  it("POST /wiki/api/search returns 400 invalid_argument for a body missing 'query'", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 10 }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
  });

  it("POST /wiki/api/search returns 400 invalid_argument for a body that isn't valid JSON", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });

    expect(response.status).toBe(400);
  });

  // Regression test: `runSearch` throwing `InvalidCursorError` (a malformed,
  // tampered, or rerank-scale-mismatched cursor — search/domain/cursor.ts's
  // `assertRerankScaleConsistent`) previously fell through this route's
  // try/catch (which only wrapped `parseSearchRequestBody`), landing on the
  // generic top-level handler's 500 instead of the 400 mcp-server's
  // search-tool.ts gives for the identical error (code-review finding, fixed
  // 2026-08-13).
  it("POST /wiki/api/search returns 400 invalid_argument when the search port throws InvalidCursorError", async () => {
    const search = { execute: vi.fn(async () => { throw new InvalidCursorError("cursor rerank-scale mismatch"); }) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "hello", cursor: "some-cursor" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
  });

  it("GET /wiki/page/{slug} renders the page as HTML on a hit", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/hello");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("Hello Page");
  });

  it("GET /wiki/page/{slug} 302-redirects to the new slug the same way the JSON route does", async () => {
    const getPage = { execute: async () => { throw new PageNotFoundError("old-slug"); } };
    const server = await startServer(
      buildDeps({ getPage, structureStore: fakeStructureStore({ getRedirect: async () => ({ id: "r1", tenantId: TENANT_ID, oldSlug: "old-slug", newSlug: "new-slug", retiredAt: "2026-01-01T00:00:00.000Z" }) }) }),
    );
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/old-slug", { redirect: "manual" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/wiki/page/new-slug");
  });

  it("GET /wiki/page/{slug} renders a 404 HTML page when the slug has no page and no redirect", async () => {
    const getPage = { execute: async () => { throw new PageNotFoundError("missing"); } };
    const server = await startServer(buildDeps({ getPage }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/missing");

    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("missing");
  });

  it("GET /wiki/structure renders the structure tree as HTML", async () => {
    const tree: StructureTree = { nodes: [{ slug: "hello", title: "Hello", kind: "entity", children: [] }] };
    const server = await startServer(buildDeps({ getStructureTree: { execute: async () => tree } }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/structure");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Hello");
  });

  it("GET /wiki/search with no 'q' renders an empty results page without calling search", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/search");

    expect(response.status).toBe(200);
    expect(search.execute).not.toHaveBeenCalled();
    const html = await response.text();
    expect(html).toContain("No results");
  });

  it("GET /wiki/search?q=... runs the search and renders results as HTML", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/search?q=hello");

    expect(response.status).toBe(200);
    expect(search.execute).toHaveBeenCalledWith("hello", expect.objectContaining({ tenantId: TENANT_ID }), expect.objectContaining({ limit: undefined }));
    const html = await response.text();
    expect(html).toContain("hello");
  });

  it("GET /wiki/search returns 400 invalid_argument for a query exceeding MAX_SEARCH_QUERY_LENGTH, without calling search", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const tooLong = "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1);
    const response = await authedGet(server.baseURL, `/wiki/search?q=${tooLong}`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
    expect(search.execute).not.toHaveBeenCalled();
  });

  it("GET /wiki/search accepts a query exactly at MAX_SEARCH_QUERY_LENGTH (boundary, not off-by-one)", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const atLimit = "a".repeat(MAX_SEARCH_QUERY_LENGTH);
    const response = await authedGet(server.baseURL, `/wiki/search?q=${atLimit}`);

    expect(response.status).toBe(200);
    expect(search.execute).toHaveBeenCalledTimes(1);
  });

  it("GET /wiki renders the tenant's front-door page", async () => {
    const getPage = { execute: vi.fn(async () => ({ ...DEFAULT_PAGE, slug: "front-door", title: "Front Door" })) };
    const server = await startServer(buildDeps({ getPage }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki");

    expect(response.status).toBe(200);
    expect(getPage.execute).toHaveBeenCalledWith({ slug: "front-door" }, expect.objectContaining({ tenantId: TENANT_ID }));
    const html = await response.text();
    expect(html).toContain("Front Door");
  });

  it("GET /wiki/ (trailing slash) also renders the tenant's front-door page", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/");

    expect(response.status).toBe(200);
  });

  it("returns 404 for an authenticated request to an unmatched /wiki/* path", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/does-not-exist");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("returns 500 internal_error, without leaking the cause, when a downstream call throws unexpectedly", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = await startServer(buildDeps({ getStructureTree: { execute: async () => { throw new Error("db is down"); } } }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
    expect(consoleError).toHaveBeenCalledWith("wiki: unhandled error handling request", expect.anything());
    consoleError.mockRestore();
  });

  it("propagates a non-WikiAuthError thrown during tenant resolution as a plain 500, never mistaking it for an auth failure", async () => {
    // `cause` here deliberately carries `httpStatus`/`reason` fields shaped
    // like WikiAuthError's own, but is NOT an instance of it — proves
    // handleRequest's `instanceof WikiAuthError` guard is load-bearing and
    // not just "does this look like one".
    const trap = Object.assign(new Error("boom"), { httpStatus: 200, reason: "not_really_an_auth_error" });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = await startServer(buildDeps({ wikiIngressStore: { findByIngressKey: async () => { throw trap; } } }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure");

    expect(response.status).toBe(500);
    consoleError.mockRestore();
  });

  it("returns 404 for GET /health (method-restricted, not just path-restricted)", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/health", server.baseURL), { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("returns 404 for POST /ready (method-restricted, not just path-restricted)", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/ready", server.baseURL), { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("does not match /wiki/api/page/{slug} for a non-GET method", async () => {
    const getPage = { execute: vi.fn(async () => DEFAULT_PAGE) };
    const server = await startServer(buildDeps({ getPage }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/page/hello", { method: "DELETE" });

    expect(response.status).toBe(404);
    expect(getPage.execute).not.toHaveBeenCalled();
  });

  it("does not match /wiki/api/structure for a non-GET method", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/structure", { method: "DELETE" });

    expect(response.status).toBe(404);
  });

  it("does not match /wiki/api/search for a GET (the anchored pathname check alone is not enough — method must be POST too)", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search");

    expect(response.status).toBe(404);
  });

  it("does not treat a POST to an unrelated path as the search route just because the method is POST", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/structure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "hello" }),
    });

    expect(response.status).toBe(404);
  });

  it("does not match /wiki/page/{slug} for a non-GET method", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/hello", { method: "DELETE" });

    expect(response.status).toBe(404);
  });

  it("does not match /wiki/search for a non-GET method", async () => {
    const search = { execute: vi.fn(async () => ({ results: [] })) };
    const server = await startServer(buildDeps({ search }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/search", { method: "POST" });

    expect(response.status).toBe(404);
    expect(search.execute).not.toHaveBeenCalled();
  });

  it("does not match /wiki for a non-GET method", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki", { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("the api page route requires the pathname to START WITH the literal prefix, not merely contain it", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/not-the-prefix/wiki/api/page/hello");

    expect(response.status).toBe(404);
  });

  it("the display page route requires the pathname to START WITH the literal prefix, not merely contain it", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/not-the-prefix/wiki/page/hello");

    expect(response.status).toBe(404);
  });

  it("close() actually shuts the underlying HTTP server down, not a no-op", async () => {
    const { server, close: closeServer } = createWikiServer(buildDeps());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const url = new URL(`http://127.0.0.1:${address.port}/health`);

    await closeServer();

    await expect(fetch(url)).rejects.toThrow();
  });

  it("POST /wiki/api/search with a genuinely empty body is treated the same as a malformed one (400)", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(400);
  });

  it("defaults to a REAL token-bucket rate limiter (never a no-op) when none is injected, eventually rejecting a burst", async () => {
    const server = await startServer(buildDeps({ rateLimiter: undefined }));
    close = server.close;

    // DEFAULT_RATE_LIMIT_CAPACITY is 60 (rate-limiter.ts) — a burst well past
    // that, fired sequentially with no artificial delay, must eventually hit
    // 429. If the default ever silently no-ops, every one of these would be
    // 200/401-range instead.
    const statuses: number[] = [];
    for (let i = 0; i < 70; i += 1) {
      const response = await authedGet(server.baseURL, "/wiki/api/structure");
      statuses.push(response.status);
    }

    expect(statuses).toContain(429);
  });

  it("rate-limits by the resolved ingressKey, not some other value, when one is present", async () => {
    const tryConsume = vi.fn(() => true);
    const server = await startServer(buildDeps({ rateLimiter: { tryConsume } }));
    close = server.close;

    await authedGet(server.baseURL, "/wiki/api/structure");

    expect(tryConsume).toHaveBeenCalledWith(VALID_INGRESS_KEY);
  });

  it("falls back to the remote address for rate-limiting (and still reports 401, not 500) when no source produces a credential at all", async () => {
    const tryConsume = vi.fn(() => true);
    const server = await startServer(buildDeps({ rateLimiter: { tryConsume } }));
    close = server.close;

    // Host "localhost" has only 1 label — below extractIngressCredentialParts's
    // 3-label subdomain-heuristic floor — so no source produces a credential
    // (unlike fetch()-to-127.0.0.1, whose 4 dot-separated octets otherwise
    // coincidentally satisfy that floor).
    const response = await rawGetWithHost(server.baseURL, "/wiki/api/structure", "localhost");

    expect(response.status).toBe(401);
    expect(tryConsume).toHaveBeenCalledWith(expect.any(String));
  });

  it("changes nothing about a rendered page when the license is valid", async () => {
    const server = await startServer(buildDeps({ licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }) }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/hello");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("License warning");
    expect(html).not.toContain("License disabled");
  });

  it("renders every page with a persistent banner naming the reason and disable date when the license is in its warning window", async () => {
    const disablesAt = new Date("2026-09-01T00:00:00.000Z");
    const server = await startServer(
      buildDeps({ licenseStatusProvider: fakeLicenseStatusProvider({ state: "warning", reason: "expired", notValidSince: new Date("2026-08-01T00:00:00.000Z"), disablesAt }) }),
    );
    close = server.close;

    const pageResponse = await authedGet(server.baseURL, "/wiki/page/hello");
    const structureResponse = await authedGet(server.baseURL, "/wiki/structure");

    expect(pageResponse.status).toBe(200);
    const pageHtml = await pageResponse.text();
    expect(pageHtml).toContain("License warning");
    expect(pageHtml).toContain("2026-09-01");
    // "every rendered wiki page" (spec-licensing.md Decision 3) — not just the page route.
    expect(structureResponse.status).toBe(200);
    expect(await structureResponse.text()).toContain("License warning");
  });

  it("serves the static refusal page instead of any WikiContent for every /wiki route when the license is disabled, with no downstream call made", async () => {
    const getPage = { execute: vi.fn(async () => DEFAULT_PAGE) };
    const getStructureTree = { execute: vi.fn(async () => EMPTY_STRUCTURE_TREE) };
    const server = await startServer(
      buildDeps({
        getPage,
        getStructureTree,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "disabled", reason: "subscription_lapsed", notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
      }),
    );
    close = server.close;

    const pageResponse = await authedGet(server.baseURL, "/wiki/page/hello");
    const structureResponse = await authedGet(server.baseURL, "/wiki/structure");

    expect(pageResponse.status).toBe(402);
    expect(await pageResponse.text()).toContain("License disabled");
    expect(structureResponse.status).toBe(402);
    expect(getPage.execute).not.toHaveBeenCalled();
    expect(getStructureTree.execute).not.toHaveBeenCalled();
  });

  it("serves the static refusal page, without fabricating a reason, when getStatus itself throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const getPage = { execute: vi.fn(async () => DEFAULT_PAGE) };
    const server = await startServer(
      buildDeps({ getPage, licenseStatusProvider: { getStatus: async () => { throw new Error("licensing db is down"); } } }),
    );
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/page/hello");

    expect(response.status).toBe(402);
    expect(await response.text()).toContain("License disabled");
    expect(getPage.execute).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("renders the empty-query search page with an actually-empty query, not a placeholder", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/search");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('value=""');
  });

  it("POST /wiki/api/answer runs the answer and returns the result as JSON", async () => {
    const answerResult: AnswerResult = { status: "answered", answer: "Widgets are great.", citations: [] };
    const answer = { execute: vi.fn(async () => answerResult) };
    const server = await startServer(buildDeps({ answer }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "what are widgets" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(answerResult);
    expect(answer.execute).toHaveBeenCalledWith("what are widgets", expect.objectContaining({ tenantId: TENANT_ID }), { limit: undefined });
  });

  it("POST /wiki/api/answer returns 400 invalid_argument for a body missing 'query'", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
  });

  it("GET /wiki/ask renders the answer as HTML, mirroring /wiki/search's own pattern", async () => {
    const answerResult: AnswerResult = { status: "answered", answer: "Widgets are **great**.", citations: [] };
    const answer = { execute: vi.fn(async () => answerResult) };
    const server = await startServer(buildDeps({ answer }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/ask?q=what+are+widgets");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<strong>great</strong>");
  });

  it("GET /wiki/ask with no 'q' renders the no-results state without calling the answer port", async () => {
    const answer = { execute: vi.fn(async () => ({ status: "no_results" as const })) };
    const server = await startServer(buildDeps({ answer }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/ask");

    expect(response.status).toBe(200);
    expect(answer.execute).not.toHaveBeenCalled();
    const html = await response.text();
    expect(html).toContain("No results found.");
  });

  it("GET /wiki/ask returns 400 invalid_argument for a query exceeding MAX_ANSWER_QUERY_LENGTH, without calling the answer port", async () => {
    const answer = { execute: vi.fn(async () => ({ status: "no_results" as const })) };
    const server = await startServer(buildDeps({ answer }));
    close = server.close;

    const tooLong = "a".repeat(MAX_ANSWER_QUERY_LENGTH + 1);
    const response = await authedGet(server.baseURL, `/wiki/ask?q=${tooLong}`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
    expect(answer.execute).not.toHaveBeenCalled();
  });

  it("GET /wiki/ask accepts a query exactly at MAX_ANSWER_QUERY_LENGTH (boundary, not off-by-one)", async () => {
    const answerResult: AnswerResult = { status: "answered", answer: "Widgets are great.", citations: [] };
    const answer = { execute: vi.fn(async () => answerResult) };
    const server = await startServer(buildDeps({ answer }));
    close = server.close;

    const atLimit = "a".repeat(MAX_ANSWER_QUERY_LENGTH);
    const response = await authedGet(server.baseURL, `/wiki/ask?q=${atLimit}`);

    expect(response.status).toBe(200);
    expect(answer.execute).toHaveBeenCalledTimes(1);
  });

  it("WIKI_ANSWER_SYNTHESIS_ENABLED=false makes POST /wiki/api/answer unreachable, indistinguishable from a route that doesn't exist", async () => {
    const answer = { execute: vi.fn(async () => ({ status: "no_results" as const })) };
    const server = await startServer(buildDeps({ answer, answerSynthesisEnabled: false }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(answer.execute).not.toHaveBeenCalled();
  });

  it("WIKI_ANSWER_SYNTHESIS_ENABLED=false makes GET /wiki/ask unreachable too", async () => {
    const answer = { execute: vi.fn(async () => ({ status: "no_results" as const })) };
    const server = await startServer(buildDeps({ answer, answerSynthesisEnabled: false }));
    close = server.close;

    const response = await authedGet(server.baseURL, "/wiki/ask?q=widgets");

    expect(response.status).toBe(404);
    expect(answer.execute).not.toHaveBeenCalled();
  });

  it("exhausting the answer rate-limit bucket never affects the search/page bucket, and vice versa (the two buckets are independent)", async () => {
    const server = await startServer(
      buildDeps({
        rateLimiter: new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0 }),
        answerRateLimiter: new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0 }),
      }),
    );
    close = server.close;

    // Exhaust the ANSWER bucket (capacity 1) with two requests to /wiki/api/answer.
    const firstAnswer = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });
    expect(firstAnswer.status).toBe(200);
    const secondAnswer = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });
    expect(secondAnswer.status).toBe(429);

    // The default (search/page) bucket still has its own untouched capacity.
    const structureResponse = await authedGet(server.baseURL, "/wiki/api/structure");
    expect(structureResponse.status).toBe(200);

    // Now exhaust the DEFAULT bucket — the answer bucket, already exhausted
    // above, stays exhausted (independent state), proving neither bucket
    // leaks capacity into the other in either direction.
    const secondStructure = await authedGet(server.baseURL, "/wiki/api/structure");
    expect(secondStructure.status).toBe(429);
    const thirdAnswer = await authedGet(server.baseURL, "/wiki/api/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });
    expect(thirdAnswer.status).toBe(429);
  });
});
