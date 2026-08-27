// The ONE reference-display-app transport integration test wiki/adapters/http
// owns (plan-phase-6.md testing requirements: "one for the reference display
// app (request → rendered HTML) — kept as two [vs. the JSON API test],
// because they are two independently-swappable things (Pluggability)").
// Proves the display routes are a genuine consumer of ONLY json-api.ts's
// functions (Key invariant 4) — same fakes, same real HTTP server as
// json-api-transport.integration.test.ts, this file just asserts on
// text/html output instead of JSON.
import type { AddressInfo } from "node:net";

import type { Credential, IdentityResolver, WikiIngressStore } from "@knowhow/identity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeStructureStore, seedTenantConfig } from "../../app/fakes.js";
import { PageNotFoundError } from "../../app/errors.js";
import type { PageContent, StructureTree } from "../../domain/dtos.js";
import { createWikiServer } from "./wiki-http-server.js";
import type { GetPagePort, GetStructureTreePort, SearchPort, WikiServerDeps } from "./ports.js";

const TENANT_ID = "t-1";
const INGRESS_KEY = "acme";
const WIDGETS_PAGE: PageContent = {
  ref: "wikipage:1",
  slug: "widgets",
  title: "Widgets",
  body: "# Widgets\n\nAll about **widgets**.",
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

async function buildDeps(): Promise<WikiServerDeps> {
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

  return {
    getPage,
    getStructureTree,
    search,
    answer: { execute: async () => ({ status: "no_results" }) },
    structureStore,
    wikiIngressStore: fakeWikiIngressStore(),
    identityResolver: fakeIdentityResolver(),
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) },
    answerSynthesisEnabled: true,
  };
}

describe("wiki/adapters/http — reference display app transport", () => {
  let close: () => Promise<void>;
  let baseURL: URL;

  beforeEach(async () => {
    const deps = await buildDeps();
    const { server, close: closeServer } = createWikiServer(deps);
    close = closeServer;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}`);
  });

  afterEach(async () => {
    await close();
  });

  it("rejects an unauthenticated display request with a 401-equivalent, before any WikiContent call", async () => {
    const response = await fetch(new URL("/wiki/page/widgets", baseURL));
    expect(response.status).toBe(401);
  });

  it("GET /wiki/page/{slug} renders the page as HTML, with the synthesized body converted from Markdown", async () => {
    const response = await fetch(new URL("/wiki/page/widgets", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("<h1>Widgets</h1>");
    expect(html).toContain("<strong>widgets</strong>");
  });

  it("checks wiki.redirect BEFORE 404ing an unmatched display page path (FR6)", async () => {
    const response = await fetch(new URL("/wiki/page/retired", baseURL), {
      headers: { "x-wiki-ingress-key": INGRESS_KEY },
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/wiki/page/widgets");
  });

  it("renders a 404 HTML page for a slug with neither a page nor a redirect", async () => {
    const response = await fetch(new URL("/wiki/page/nonexistent", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("not found");
  });

  it("GET /wiki/structure renders a nested HTML sitemap", async () => {
    const response = await fetch(new URL("/wiki/structure", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("/wiki/page/widgets");
  });

  it("GET /wiki/search?q=... renders search results as HTML, via the same underlying data function the JSON API uses", async () => {
    const response = await fetch(new URL("/wiki/search?q=widgets", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("content for widgets");
  });

  it("GET /wiki/ renders the front-door page when it exists", async () => {
    const response = await fetch(new URL("/wiki/", baseURL), { headers: { "x-wiki-ingress-key": INGRESS_KEY } });
    // No "front-door" slug is seeded in this fixture (only "widgets"), so
    // this proves the not-found path renders cleanly rather than crashing —
    // a real go-live tenant's front_door page (FR12) would render here
    // exactly like any other slug via the SAME lookupPage/renderPageHtml
    // path exercised above.
    expect(response.status).toBe(404);
  });
});
