// WikiContent CONTRACT TEST (rule-testing's stated purpose: prove
// GetPage/GetStructureTree/Search return the documented DTO shapes given a
// fixed KB state — spec-wiki.md "Testing implications": "this is what lets
// a future display/export adapter land with adapter-level tests only").
// Deliberately kept separate from get-page.test.ts/get-structure-tree.test.ts/
// search.test.ts's own behavioral tests (Key invariant 4) — this file's ONLY
// job is asserting the OUTPUT SHAPE against `WikiContent`'s port signature,
// against one fixed KB fixture shared by all three use cases.
import { describe, expect, it, vi } from "vitest";

import { NOT_FOUND } from "@knowhow/search";

import type { WikiContent } from "../domain/ports.js";
import { Answer } from "./answer.js";
import { createFakeStructureStore, seedPage } from "./fakes.js";
import { GetPage } from "./get-page.js";
import { GetStructureTree } from "./get-structure-tree.js";
import type { AnswerQueryPort, GetRelatedQueryPort, PageSynthesizer, QueryContext, ScoredResult, SearchQueryPort } from "./ports.js";
import { Search } from "./search.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "tenant-a",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
  includeExpired: false,
};

function fixedKbState() {
  const store = createFakeStructureStore();
  seedPage(store.state, "tenant-a", { id: "1", slug: "pricing-hub", title: "Pricing", kind: "hub" });
  seedPage(store.state, "tenant-a", {
    id: "2",
    slug: "surge-pricing",
    title: "Surge pricing",
    kind: "cluster",
    sidebarPath: "pricing-hub",
    memberEntityIds: ["e1"],
  });
  return store;
}

const SEARCH_RESULT: ScoredResult = {
  ref: { type: "chunk", id: "c1" },
  content: "Surge pricing raises rates during high demand.",
  score: 0.9,
  factContext: null,
  summary: "Surge summary",
  matchedExcerpt: "raises rates",
  conflictFlag: null,
};

function makeWikiContent(): WikiContent {
  const store = fixedKbState();
  const search: SearchQueryPort = {
    execute: vi.fn(async () => ({
      results: [SEARCH_RESULT],
      nextCursor: undefined,
      plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } },
    })),
  };
  const getRelated: GetRelatedQueryPort = { execute: vi.fn(async () => NOT_FOUND) };
  const pageSynthesizer: PageSynthesizer = { synthesizePage: vi.fn(async () => "Body citing[^chunk:c1] a source.") };

  const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer });
  const getStructureTree = new GetStructureTree({ structureStore: store });
  const wikiSearch = new Search({ search });
  const answerQuery: AnswerQueryPort = {
    execute: vi.fn(async () => ({
      status: "answered" as const,
      answer: "Surge pricing raises rates during high demand.[^chunk:c1]",
      citations: [
        {
          citationKey: "chunk:c1",
          ref: { type: "chunk", id: "c1" },
          title: "Surge summary",
          quote: "raises rates",
          trustTier: null,
          epistemicStatus: null,
        },
      ],
    })),
  };
  const wikiAnswer = new Answer({ answer: answerQuery });

  return {
    getPage: (ref, ctx) => getPage.execute(ref, ctx),
    getStructureTree: (ctx) => getStructureTree.execute(ctx),
    search: (query, ctx, opts) => wikiSearch.execute(query, ctx, opts),
    answer: (query, ctx, opts) => wikiAnswer.execute(query, ctx, opts),
  };
}

describe("WikiContent contract", () => {
  it("GetPage returns the documented PageContent shape", async () => {
    const wikiContent = makeWikiContent();

    const page = await wikiContent.getPage({ slug: "surge-pricing" }, QUERY_CONTEXT);

    expect(page).toMatchObject({
      ref: expect.stringMatching(/^wikipage:/),
      slug: "surge-pricing",
      title: "Surge pricing",
      body: expect.any(String),
      citations: expect.any(Array),
      memberEntities: expect.any(Array),
      breadcrumbs: expect.any(Array),
      updatedAt: expect.any(String),
    });
    expect(page.breadcrumbs).toEqual([{ slug: "pricing-hub", title: "Pricing" }]);
  });

  it("GetStructureTree returns the documented recursive StructureTree shape", async () => {
    const wikiContent = makeWikiContent();

    const tree = await wikiContent.getStructureTree(QUERY_CONTEXT);

    expect(tree).toEqual({
      nodes: [
        {
          slug: "pricing-hub",
          title: "Pricing",
          kind: "hub",
          children: [{ slug: "surge-pricing", title: "Surge pricing", kind: "cluster", children: [] }],
        },
      ],
    });
  });

  it("Search returns the documented SearchResults shape, identical to search/app.Search's own", async () => {
    const wikiContent = makeWikiContent();

    const results = await wikiContent.search("surge pricing", QUERY_CONTEXT, { limit: 10 });

    expect(results).toEqual({ results: [SEARCH_RESULT], nextCursor: undefined });
  });

  it("Answer returns the documented AnswerResult 'answered' shape, citations resolved to this module's own Citation type", async () => {
    const wikiContent = makeWikiContent();

    const result = await wikiContent.answer("surge pricing", QUERY_CONTEXT, { limit: 10 });

    expect(result).toEqual({
      status: "answered",
      answer: "Surge pricing raises rates during high demand.[^chunk:c1]",
      citations: [
        {
          ref: { type: "chunk", id: "c1" },
          title: "Surge summary",
          url: null,
          quote: "raises rates",
          sourceType: null,
          trustTier: null,
          epistemicStatus: null,
        },
      ],
    });
  });
});
