// The ONE JSON-API transport integration test wiki/adapters/http owns
// (rule-testing rule 7 — "one per adapter... do not re-test business
// logic here"; plan-phase-6.md testing requirements: "One transport-level
// test for wiki/adapters/http's JSON API... kept as two [vs. the display
// app]... because they are two independently-swappable things
// (Pluggability)"). Proves the REAL node:http wiring — a request in over a
// real TCP socket, real routing/redirect-before-404/rate-limit framing, and
// a real JSON response out. `WikiContent`'s three use cases
// (getPage/getStructureTree/search) and identity/'s `IdentityResolver`/
// `WikiIngressStore` are all faked — this test is about TRANSPORT wiring,
// not re-testing wiki/app's or identity/'s own logic (already covered by
// their own unit suites). `structureStore` uses the real in-memory
// `createFakeStructureStore` (app/fakes.ts) so the redirect-before-404 (FR6)
// and tenant-config-driven `fixedAccessLevel` behavior are exercised
// against real (if in-memory) read/write logic, not a hollow stub.
import type { AddressInfo } from "node:net";

import type { Credential, IdentityResolver, WikiIngressStore } from "@knowhow/identity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeStructureStore, seedTenantConfig, type FakeStructureStore } from "../../app/fakes.js";
import { PageNotFoundError } from "../../app/errors.js";
import type { AnswerResult, PageContent, StructureTree } from "../../domain/dtos.js";
import { TokenBucketRateLimiter } from "./rate-limiter.js";
import { createWikiServer } from "./wiki-http-server.js";
import type { AnswerPort, GetPagePort, GetStructureTreePort, SearchPort, WikiServerDeps } from "./ports.js";

const TENANT_ID = "t-1";
const INGRESS_KEY = "acme";
const WIDGETS_PAGE: PageContent = {
  ref: "wikipage:1",
  slug: "widgets",
  title: "Widgets",
  body: "All about widgets.",
  citations: [],
  memberEntities: [],
  breadcrumbs: [],
  updatedAt: "2026-07-24T00:00:00.000Z",
};

function fakeIdentityResolver(): IdentityResolver {
  return {
    resolve: async (credential: Credential) => {
      if (credential.kind === "wiki_request" && credential.ingressKey === INGRESS_KEY) {
        return { ok: true, principal: { tenantId: TENANT_ID, accessLevel: credential.fixedAccessLevel, subject: `wiki:${INGRESS_KEY}` } };
      }
      return { ok: false, reason: "unauthenticated" };
    },
  };
}

function fakeWikiIngressStore(): WikiIngressStore {
  return {
    findByIngressKey: async (key) => (key === INGRESS_KEY ? { tenantId: TENANT_ID, secretHash: null, status: "active" } : null),
  };
}

async function buildDeps(): Promise<{ deps: WikiServerDeps; structureStore: FakeStructureStore }> {
  const structureStore = createFakeStructureStore();
  seedTenantConfig(structureStore.state, TENANT_ID, { accessLevel: "internal", status: "active" });
  await structureStore.writeRedirect(TENANT_ID, { oldSlug: "retired", newSlug: "widgets" });

  const getPage: GetPagePort = {
    execute: async (ref, queryContext) => {
      if ("slug" in ref && ref.slug === "widgets" && queryContext.tenantId === TENANT_ID) {
        return WIDGETS_PAGE;
      }
      throw new PageNotFoundError("slug" in ref ? ref.slug : ref.ref);
    },
  };
  const structureTree: StructureTree = { nodes: [{ slug: "widgets", title: "Widgets", kind: "entity", children: [] }] };
  const getStructureTree: GetStructureTreePort = { execute: async () => structureTree };
  const search: SearchPort = {
    execute: async (query) => ({
      results: [
        {
          ref: { type: "chunk", id: "c1" },
          content: `content for ${query}`,
          score: 0.5,
          factContext: null,
          summary: null,
          matchedExcerpt: null,
          conflictFlag: null,
        },
      ],
    }),
  };

  const answer: AnswerPort = {
    execute: async (query) => ({ status: "answered", answer: `answer for ${query}`, citations: [] }),
  };

  const deps: WikiServerDeps = {
    getPage,
    getStructureTree,
    search,
    answer,
    structureStore,
    wikiIngressStore: fakeWikiIngressStore(),
    identityResolver: fakeIdentityResolver(),
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) },
    answerSynthesisEnabled: true,
  };
  return { deps, structureStore };
}

describe("wiki/adapters/http — JSON API transport", () => {
  let close: () => Promise<void>;
  let baseURL: URL;

  beforeEach(async () => {
    const { deps } = await buildDeps();
    const { server, close: closeServer } = createWikiServer(deps, { readinessCheck: () => Promise.resolve(true) });
    close = closeServer;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}`);
  });

  afterEach(async () => {
    await close();
  });

  it("GET /health returns 200 whenever the process is up", async () => {
    const response = await fetch(new URL("/health", baseURL));
    expect(response.status).toBe(200);
  });

  it("GET /ready returns 200 once the injected readiness check reports true", async () => {
    const response = await fetch(new URL("/ready", baseURL));
    expect(response.status).toBe(200);
  });

  it("rejects an unauthenticated request with a 401-equivalent, before any WikiContent call", async () => {
    const response = await fetch(new URL("/wiki/api/page/widgets", baseURL));
    expect(response.status).toBe(401);
  });

  it("GET /wiki/api/page/{slug} returns the page as JSON for an authenticated request", async () => {
    const response = await fetch(new URL("/wiki/api/page/widgets", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as PageContent;
    expect(body).toEqual(WIDGETS_PAGE);
  });

  it("checks wiki.redirect BEFORE 404ing an unmatched page path (FR6)", async () => {
    const response = await fetch(new URL("/wiki/api/page/retired", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/wiki/api/page/widgets");
  });

  it("returns 404 for a slug with neither a page nor a redirect", async () => {
    const response = await fetch(new URL("/wiki/api/page/nonexistent", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
    });
    expect(response.status).toBe(404);
  });

  it("GET /wiki/api/structure returns the structure tree as JSON", async () => {
    const response = await fetch(new URL("/wiki/api/structure", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as StructureTree;
    expect(body.nodes[0]?.slug).toBe("widgets");
  });

  it("POST /wiki/api/search returns SearchResults as JSON, reusing search/app's own result shape verbatim", async () => {
    const response = await fetch(new URL("/wiki/api/search", baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": INGRESS_KEY, "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Array<{ content: string }> };
    expect(body.results[0]?.content).toBe("content for widgets");
  });

  it("POST /wiki/api/answer returns AnswerResult as JSON, reusing WikiContent.answer's own result shape verbatim", async () => {
    const response = await fetch(new URL("/wiki/api/answer", baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": INGRESS_KEY, "content-type": "application/json" },
      body: JSON.stringify({ query: "widgets" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as AnswerResult;
    expect(body).toEqual({ status: "answered", answer: "answer for widgets", citations: [] });
  });

  it("POST /wiki/api/answer with an invalid body returns 400", async () => {
    const response = await fetch(new URL("/wiki/api/answer", baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": INGRESS_KEY, "content-type": "application/json" },
      body: JSON.stringify({ notQuery: true }),
    });
    expect(response.status).toBe(400);
  });

  it("POST /wiki/api/search with an invalid body returns 400", async () => {
    const response = await fetch(new URL("/wiki/api/search", baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": INGRESS_KEY, "content-type": "application/json" },
      body: JSON.stringify({ notQuery: true }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects a go-live-pending tenant's request with 403, before any WikiContent call (spec-wiki.md FR7)", async () => {
    const { deps, structureStore } = await buildDeps();
    seedTenantConfig(structureStore.state, TENANT_ID, { accessLevel: "internal", status: "go-live-pending" });
    const { server, close: closeServer } = createWikiServer(deps, { readinessCheck: () => Promise.resolve(true) });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const goLivePendingBaseURL = new URL(`http://127.0.0.1:${address.port}`);

      const response = await fetch(new URL("/wiki/api/page/widgets", goLivePendingBaseURL), {
        headers: { "x-wiki-ingress-key": INGRESS_KEY },
      });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("go_live_pending");
    } finally {
      await closeServer();
    }
  });

  it("a forged tenant_id/access_level query param has no effect — the server-resolved tenant's own page is always returned", async () => {
    const response = await fetch(new URL("/wiki/api/page/widgets?tenant_id=evil&access_level=confidential", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as PageContent;
    expect(body.slug).toBe("widgets");
  });
});

describe("wiki/adapters/http — rate limiting", () => {
  it("returns 429 once the injected rate limiter's bucket is exhausted, before any WikiContent call", async () => {
    const { deps } = await buildDeps();
    deps.rateLimiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0 });
    const { server, close } = createWikiServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const baseURL = new URL(`http://127.0.0.1:${address.port}`);

    try {
      const first = await fetch(new URL("/wiki/api/structure", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
      expect(first.status).toBe(200);

      const second = await fetch(new URL("/wiki/api/structure", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
      expect(second.status).toBe(429);
    } finally {
      await close();
    }
  });

  it("bounds an unauthenticated request via the remote-address fallback bucket — a 429 fires without the identity resolver ever being called", async () => {
    // rate-limiter.ts's own header comment: "an unauthenticated/malformed
    // request has no ingressKey yet — it must still be rate-limited, or an
    // attacker with no valid key could flood the process for free." The
    // existing 429 test above only ever supplies a VALID ingress key, so it
    // only proves the authenticated-key bucket works — this proves the
    // unauthenticated/remoteAddress-fallback bucket (rateLimitKey's `??
    // req.socket.remoteAddress` branch in wiki-http-server.ts) is real, and
    // that rate limiting runs strictly before auth (identityResolver.resolve
    // is never reached).
    const { deps } = await buildDeps();
    let identityResolverCalls = 0;
    const innerIdentityResolver = deps.identityResolver;
    deps.identityResolver = {
      resolve: async (credential) => {
        identityResolverCalls += 1;
        return innerIdentityResolver.resolve(credential);
      },
    };
    deps.rateLimiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0 });
    const { server, close } = createWikiServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const baseURL = new URL(`http://127.0.0.1:${address.port}`);

    try {
      // No ingress credential of any kind (no header/query param, and "Host"
      // has too few labels for the subdomain heuristic) — this request's
      // remote-address bucket still has its one capacity-1 token, so it is
      // rejected for lack of auth (401), not for rate limiting.
      const first = await fetch(new URL("/wiki/api/structure", baseURL));
      expect(first.status).toBe(401);

      // The SAME client's remote address already spent its only token above
      // — this second unauthenticated request must be rejected by the rate
      // limiter itself (429), proving the fallback-to-remote-address bucket
      // actually bounds repeat requests from a caller with no valid key.
      const second = await fetch(new URL("/wiki/api/structure", baseURL));
      expect(second.status).toBe(429);
    } finally {
      await close();
    }

    expect(identityResolverCalls).toBe(0);
  });
});
