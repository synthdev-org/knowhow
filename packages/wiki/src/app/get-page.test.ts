// Unit tests for GetPage (rule-testing rule 4 — faked search/app Search,
// faked GetRelated, faked PageSynthesizer, faked StructureStore).
import { describe, expect, it, vi } from "vitest";

import { NOT_FOUND } from "@knowhow/search";

import { createFakeStructureStore, seedPage } from "./fakes.js";
import { GetPage } from "./get-page.js";
import type { GetRelatedQueryPort, PageSynthesizer, QueryContext, ScoredResult, SearchQueryPort, SearchResult } from "./ports.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "tenant-a",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
  includeExpired: false,
};

function searchResult(results: ScoredResult[]): SearchResult {
  return {
    results,
    nextCursor: undefined,
    plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
  };
}

function scoredResult(overrides: Partial<ScoredResult> & { ref: ScoredResult["ref"] }): ScoredResult {
  return { content: "content", score: 1, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null, llmEnrichment: true, ...overrides };
}

function fakeSearch(overrides: Partial<SearchQueryPort> = {}): SearchQueryPort {
  return { execute: vi.fn(async () => searchResult([])), ...overrides };
}

function fakeGetRelated(overrides: Partial<GetRelatedQueryPort> = {}): GetRelatedQueryPort {
  return { execute: vi.fn(async () => NOT_FOUND), ...overrides };
}

function fakePageSynthesizer(overrides: Partial<PageSynthesizer> = {}): PageSynthesizer {
  return { synthesizePage: vi.fn(async () => "synthesized body"), ...overrides };
}

describe("GetPage — hub/front_door skip synthesis", () => {
  it("never calls search or pageSynthesizer for a hub page", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "pricing-hub", title: "Pricing", kind: "hub" });
    seedPage(store.state, "tenant-a", { id: "2", slug: "surge", title: "Surge", kind: "cluster", sidebarPath: "pricing-hub" });
    const search = fakeSearch();
    const getRelated = fakeGetRelated();
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer });

    const result = await getPage.execute({ slug: "pricing-hub" }, QUERY_CONTEXT);

    expect(pageSynthesizer.synthesizePage).not.toHaveBeenCalled();
    expect(search.execute).not.toHaveBeenCalled();
    expect(result.citations).toEqual([]);
    expect(result.memberEntities).toEqual([]);
    expect(result.body).toContain("Surge");
  });

  it("never calls search or pageSynthesizer for the front_door page", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "front-door", title: "Home", kind: "front_door" });
    seedPage(store.state, "tenant-a", { id: "2", slug: "pricing", title: "Pricing", kind: "cluster" });
    const search = fakeSearch();
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    const result = await getPage.execute({ slug: "front-door" }, QUERY_CONTEXT);

    expect(pageSynthesizer.synthesizePage).not.toHaveBeenCalled();
    expect(search.execute).not.toHaveBeenCalled();
    expect(result.body).toContain("Pricing");
  });
});

describe("GetPage — entity/cluster/source_hierarchy synthesize via search + PageSynthesizer", () => {
  it("calls Search with the page title, then PageSynthesizer with the assembled input", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "surge-pricing", title: "Surge pricing", kind: "cluster", memberEntityIds: ["e1"] });
    const search = fakeSearch({
      execute: vi.fn(async () =>
        searchResult([
          scoredResult({
            ref: { type: "chunk", id: "c1" },
            content: "Surge pricing raises rates during high demand.",
            score: 0.9,
            summary: "Surge pricing summary",
            matchedExcerpt: "raises rates during high demand",
          }),
        ]),
      ),
    });
    const pageSynthesizer = fakePageSynthesizer({
      synthesizePage: vi.fn(async () => "Prose citing[^chunk:c1] the source."),
    });
    const getRelated = fakeGetRelated();
    const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer });

    const result = await getPage.execute({ slug: "surge-pricing" }, QUERY_CONTEXT);

    expect(search.execute).toHaveBeenCalledWith("Surge pricing", QUERY_CONTEXT, { limit: 12, noQueryRewrite: true });
    expect(pageSynthesizer.synthesizePage).toHaveBeenCalledWith(
      {
        kind: "cluster",
        title: "cluster page",
        sources: [
          {
            citationKey: "chunk:c1",
            title: "Surge pricing summary",
            content: "Surge pricing raises rates during high demand.",
            epistemicStatus: undefined,
          },
        ],
      },
      "tenant-a",
    );
    expect(result.body).toBe("Prose citing[^chunk:c1] the source.");
  });

  it("never sends a derived (entity/cluster) page title to the model, but keeps a source_hierarchy title", async () => {
    const run = async (kind: "entity" | "cluster" | "source_hierarchy") => {
      const store = createFakeStructureStore();
      seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "FLAGGED-SYMBOL", kind });
      const synthesizePage = vi.fn(async () => "body");
      const search = fakeSearch({ execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" }, content: "allowed", score: 0.9 })])) });
      await new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer: { synthesizePage } }).execute({ slug: "p" }, QUERY_CONTEXT);
      return (synthesizePage.mock.calls as unknown as Array<[{ title: string }]>)[0]![0].title;
    };

    expect(await run("entity")).toBe("entity page");
    expect(await run("cluster")).toBe("cluster page");
    expect(await run("source_hierarchy")).toBe("FLAGGED-SYMBOL");
  });

  it("filters citations down to only the footnote keys the synthesized body actually used", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "cluster" });
    const search = fakeSearch({
      execute: vi.fn(async () =>
        searchResult([
          scoredResult({ ref: { type: "chunk", id: "used" }, content: "used content", matchedExcerpt: "quote" }),
          scoredResult({ ref: { type: "chunk", id: "unused" }, content: "unused content", score: 0.5 }),
        ]),
      ),
    });
    const pageSynthesizer = fakePageSynthesizer({ synthesizePage: vi.fn(async () => "Cites[^chunk:used] only.") });
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]!.ref).toEqual({ type: "chunk", id: "used" });
    expect(result.citations[0]!.quote).toBe("quote");
  });

  it("never sends flagged or unknown-stamp text to the synthesizer, nor cites it; all-restricted gives the restricted notice without a model call", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "cluster" });
    const mixed = searchResult([
      scoredResult({ ref: { type: "chunk", id: "ok" }, content: "fine text" }),
      scoredResult({ ref: { type: "chunk", id: "flagged" }, content: "FLAGGED-SECRET", llmEnrichment: false }),
      scoredResult({ ref: { type: "chunk", id: "unknown" }, content: "FLAGGED-SECRET", llmEnrichment: undefined }),
    ]);
    const synthesizePage = vi.fn(async () => "Cites[^chunk:ok][^chunk:flagged][^chunk:unknown]");
    const result = await new GetPage({ structureStore: store, search: fakeSearch({ execute: vi.fn(async () => mixed) }), getRelated: fakeGetRelated(), pageSynthesizer: { synthesizePage } }).execute({ slug: "p" }, QUERY_CONTEXT);
    expect(JSON.stringify(synthesizePage.mock.calls)).not.toContain("FLAGGED-SECRET");
    expect(result.citations.map((c) => c.ref.id)).toEqual(["ok"]);

    const none = vi.fn(async () => "x");
    const onRestricted = vi.fn();
    const restricted = searchResult([scoredResult({ ref: { type: "chunk", id: "f" }, content: "FLAGGED-SECRET", llmEnrichment: false })]);
    const r2 = await new GetPage({ structureStore: store, search: fakeSearch({ execute: vi.fn(async () => restricted) }), getRelated: fakeGetRelated(), pageSynthesizer: { synthesizePage: none }, onRestricted }).execute({ slug: "p" }, QUERY_CONTEXT);
    expect(none).not.toHaveBeenCalled();
    expect(onRestricted).toHaveBeenCalledTimes(1);
    expect(r2.body).toContain("restricted from AI processing");
    expect(r2.citations).toEqual([]);
  });

  it("degrades to a retrieval-degraded notice, never crashes, when Search throws — and logs the failure", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const search = fakeSearch({
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(pageSynthesizer.synthesizePage).not.toHaveBeenCalled();
    expect(result.citations).toEqual([]);
    expect(result.body).toContain("temporarily unavailable");
    expect(consoleError).toHaveBeenCalledWith("wiki: GetPage degraded — Search failed", expect.objectContaining({ tenantId: "tenant-a", slug: "p" }));
    consoleError.mockRestore();
  });

  it("degrades when Search returns zero results (nothing to synthesize from) — without logging, since this is an expected non-error state", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(result.body).toContain("temporarily unavailable");
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("degrades when PageSynthesizer throws — and logs the failure", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])),
    });
    const pageSynthesizer = fakePageSynthesizer({
      synthesizePage: vi.fn(async () => {
        throw new Error("synthesis failed");
      }),
    });
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(result.body).toContain("temporarily unavailable");
    expect(consoleError).toHaveBeenCalledWith("wiki: GetPage degraded — PageSynthesizer failed", expect.objectContaining({ tenantId: "tenant-a", slug: "p" }));
    consoleError.mockRestore();
  });

  it("resolves memberEntities via GetRelated, skipping ids that resolve NotFound", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "cluster", memberEntityIds: ["e1", "chunk-id-not-an-entity"] });
    const getRelated = fakeGetRelated({
      execute: vi.fn(async (entityRef: string) => (entityRef === "entity:e1" ? { entity: { id: "e1", name: "Entity One", type: "service", metadata: {} }, related: [] } : NOT_FOUND)),
    });
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])),
    });
    const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    // Real GetRelated (search/app.GetRelated via ref-codec.parseEntitySelector) only treats a
    // ref as an ID lookup when it carries the "entity:" prefix — a bare id like the raw
    // memberEntityIds UUID falls through to a name lookup and would always resolve NotFound in
    // production. Asserting the exact outgoing ref (not just the returned mapping) is what
    // catches that regression, which a looser id-shaped fake previously missed entirely.
    expect(getRelated.execute).toHaveBeenCalledWith("entity:e1", undefined, 0, undefined, QUERY_CONTEXT);
    expect(getRelated.execute).toHaveBeenCalledWith("entity:chunk-id-not-an-entity", undefined, 0, undefined, QUERY_CONTEXT);
    expect(result.memberEntities).toEqual([{ ref: "entity:e1", name: "Entity One", type: "service" }]);
  });

  it("throws PageNotFoundError for a ref that doesn't resolve to any page", async () => {
    const store = createFakeStructureStore();
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    await expect(getPage.execute({ slug: "does-not-exist" }, QUERY_CONTEXT)).rejects.toThrow(/no page found/);
  });

  it("throws PageNotFoundError for a draft page fetched directly by slug, instead of rendering it", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "unreleased-feature", title: "Unreleased Feature", kind: "entity", status: "draft" });
    const search = fakeSearch();
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    await expect(getPage.execute({ slug: "unreleased-feature" }, QUERY_CONTEXT)).rejects.toThrow(/no page found/);
    expect(search.execute).not.toHaveBeenCalled();
    expect(pageSynthesizer.synthesizePage).not.toHaveBeenCalled();
  });

  it("throws PageNotFoundError for a draft hub page fetched directly by slug", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "unreleased-hub", title: "Unreleased Hub", kind: "hub", status: "draft" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    await expect(getPage.execute({ slug: "unreleased-hub" }, QUERY_CONTEXT)).rejects.toThrow(/no page found/);
  });

  it("does not truncate a source title when content length is exactly at the 80-char limit", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const content = "A".repeat(80);
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" }, content, summary: null })])),
    });
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(pageSynthesizer.synthesizePage).toHaveBeenCalledWith(expect.objectContaining({ sources: [expect.objectContaining({ title: content })] }), "tenant-a");
  });

  it("truncates a source title to 79 chars + ellipsis when content is one char over the 80-char limit", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const content = "A".repeat(81);
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" }, content, summary: null })])),
    });
    const pageSynthesizer = fakePageSynthesizer();
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    const expectedTitle = `${"A".repeat(79)}…`; // 79-char prefix + ellipsis, exactly 80 chars
    expect(expectedTitle).toHaveLength(80);
    expect(pageSynthesizer.synthesizePage).toHaveBeenCalledWith(expect.objectContaining({ sources: [expect.objectContaining({ title: expectedTitle })] }), "tenant-a");
  });

  it("sets citation trustTier/epistemicStatus to null (not undefined) when factContext is absent", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "entity" });
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" }, factContext: null })])),
    });
    const pageSynthesizer = fakePageSynthesizer({ synthesizePage: vi.fn(async () => "Cites[^chunk:c1] here.") });
    const getPage = new GetPage({ structureStore: store, search, getRelated: fakeGetRelated(), pageSynthesizer });

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(result.citations[0]!.trustTier).toBe(null);
    expect(result.citations[0]!.epistemicStatus).toBe(null);
  });

  it("caps memberEntityIds resolution at MAX_MEMBER_ENTITY_RESOLUTIONS (25), ignoring ids beyond the cap", async () => {
    const store = createFakeStructureStore();
    const memberEntityIds = Array.from({ length: 30 }, (_, i) => `e${i}`);
    seedPage(store.state, "tenant-a", { id: "1", slug: "p", title: "P", kind: "cluster", memberEntityIds });
    const getRelated = fakeGetRelated({
      execute: vi.fn(async (id: string) => ({ entity: { id, name: id, type: "service", metadata: {} }, related: [] })),
    });
    const search = fakeSearch({
      execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])),
    });
    const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "p" }, QUERY_CONTEXT);

    expect(getRelated.execute).toHaveBeenCalledTimes(25);
    expect(result.memberEntities).toHaveLength(25);
    expect(result.memberEntities.map((m) => m.ref)).not.toContain("entity:e25");
  });
});

describe("GetPage — breadcrumbs (computeBreadcrumbs)", () => {
  it("returns ancestors root-first, not leaf-first", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "root", slug: "root", title: "Root", kind: "hub", sidebarPath: "" });
    seedPage(store.state, "tenant-a", { id: "mid", slug: "mid", title: "Mid", kind: "hub", sidebarPath: "root" });
    seedPage(store.state, "tenant-a", { id: "leaf", slug: "leaf", title: "Leaf", kind: "entity", sidebarPath: "mid" });
    const getPage = new GetPage({
      structureStore: store,
      search: fakeSearch({ execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])) }),
      getRelated: fakeGetRelated(),
      pageSynthesizer: fakePageSynthesizer(),
    });

    const result = await getPage.execute({ slug: "leaf" }, QUERY_CONTEXT);

    expect(result.breadcrumbs).toEqual([
      { slug: "root", title: "Root" },
      { slug: "mid", title: "Mid" },
    ]);
  });

  it("stops at a dangling parent reference instead of crashing or fabricating a breadcrumb", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "leaf", slug: "leaf", title: "Leaf", kind: "entity", sidebarPath: "does-not-exist" });
    const getPage = new GetPage({
      structureStore: store,
      search: fakeSearch({ execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])) }),
      getRelated: fakeGetRelated(),
      pageSynthesizer: fakePageSynthesizer(),
    });

    const result = await getPage.execute({ slug: "leaf" }, QUERY_CONTEXT);

    expect(result.breadcrumbs).toEqual([]);
  });

  it("stops at a draft ancestor instead of leaking its title into a published page's breadcrumb trail", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "root", slug: "root", title: "Root", kind: "hub", sidebarPath: "" });
    seedPage(store.state, "tenant-a", {
      id: "unreleased",
      slug: "unreleased",
      title: "Unreleased Feature Q4",
      kind: "hub",
      sidebarPath: "root",
      status: "draft",
    });
    seedPage(store.state, "tenant-a", { id: "leaf", slug: "leaf", title: "Leaf", kind: "entity", sidebarPath: "unreleased" });
    const getPage = new GetPage({
      structureStore: store,
      search: fakeSearch({ execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])) }),
      getRelated: fakeGetRelated(),
      pageSynthesizer: fakePageSynthesizer(),
    });

    const result = await getPage.execute({ slug: "leaf" }, QUERY_CONTEXT);

    expect(result.breadcrumbs).toEqual([]);
  });

  it("terminates and stops re-visiting a page on a cyclic sidebarPath chain instead of looping forever", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "a", slug: "a", title: "A", kind: "hub", sidebarPath: "b" });
    seedPage(store.state, "tenant-a", { id: "b", slug: "b", title: "B", kind: "hub", sidebarPath: "a" });
    seedPage(store.state, "tenant-a", { id: "leaf", slug: "leaf", title: "Leaf", kind: "entity", sidebarPath: "a" });
    const getPage = new GetPage({
      structureStore: store,
      search: fakeSearch({ execute: vi.fn(async () => searchResult([scoredResult({ ref: { type: "chunk", id: "c1" } })])) }),
      getRelated: fakeGetRelated(),
      pageSynthesizer: fakePageSynthesizer(),
    });

    const result = await getPage.execute({ slug: "leaf" }, QUERY_CONTEXT);

    expect(result.breadcrumbs).toEqual([
      { slug: "b", title: "B" },
      { slug: "a", title: "A" },
    ]);
  });
});

describe("GetPage — hub body rendering", () => {
  it("lists only published direct children, alphabetically by title, excluding drafts and other hubs' children", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "hub", slug: "pricing-hub", title: "Pricing", kind: "hub", sidebarPath: "" });
    seedPage(store.state, "tenant-a", { id: "z", slug: "zebra", title: "Zebra", kind: "cluster", sidebarPath: "pricing-hub", status: "published" });
    seedPage(store.state, "tenant-a", { id: "ap", slug: "apple", title: "Apple", kind: "cluster", sidebarPath: "pricing-hub", status: "published" });
    seedPage(store.state, "tenant-a", { id: "dr", slug: "draft-child", title: "Draft Child", kind: "cluster", sidebarPath: "pricing-hub", status: "draft" });
    seedPage(store.state, "tenant-a", { id: "ot", slug: "other-child", title: "Other Child", kind: "cluster", sidebarPath: "other-hub", status: "published" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "pricing-hub" }, QUERY_CONTEXT);

    expect(result.body).toContain("- [Apple](apple)\n- [Zebra](zebra)");
    expect(result.body).not.toContain("Draft Child");
    expect(result.body).not.toContain("Other Child");
  });

  it("renders the exact empty-state text when a hub has no children", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "hub", slug: "empty-hub", title: "Empty", kind: "hub", sidebarPath: "" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "empty-hub" }, QUERY_CONTEXT);

    expect(result.body).toContain("No child pages yet.");
    expect(result.body).not.toContain("_No child pages yet._");
  });
});

describe("GetPage — front_door body rendering", () => {
  it("lists only published top-level pages, alphabetically by title, excluding nested pages and other front_door pages", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "fd", slug: "front-door", title: "Home", kind: "front_door", sidebarPath: "" });
    seedPage(store.state, "tenant-a", { id: "z", slug: "zebra", title: "Zebra", kind: "hub", sidebarPath: "", status: "published" });
    seedPage(store.state, "tenant-a", { id: "ap", slug: "apple", title: "Apple", kind: "hub", sidebarPath: "", status: "published" });
    seedPage(store.state, "tenant-a", { id: "dr", slug: "draft-top", title: "Draft Top", kind: "hub", sidebarPath: "", status: "draft" });
    seedPage(store.state, "tenant-a", { id: "nest", slug: "nested", title: "Nested", kind: "cluster", sidebarPath: "zebra", status: "published" });
    seedPage(store.state, "tenant-a", { id: "fd2", slug: "other-front-door", title: "Other Front Door", kind: "front_door", sidebarPath: "", status: "published" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "front-door" }, QUERY_CONTEXT);

    expect(result.body).toContain("- [Apple](apple)\n- [Zebra](zebra)");
    expect(result.body).not.toContain("Draft Top");
    expect(result.body).not.toContain("Nested");
    expect(result.body).not.toContain("Other Front Door");
  });

  it("renders the exact empty-state text when there are no published top-level pages", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "fd", slug: "front-door", title: "Home", kind: "front_door", sidebarPath: "" });
    const getPage = new GetPage({ structureStore: store, search: fakeSearch(), getRelated: fakeGetRelated(), pageSynthesizer: fakePageSynthesizer() });

    const result = await getPage.execute({ slug: "front-door" }, QUERY_CONTEXT);

    expect(result.body).toContain("Nothing published yet.");
    expect(result.body).not.toContain("_Nothing published yet._");
  });
});
