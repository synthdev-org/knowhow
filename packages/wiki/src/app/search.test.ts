// Unit tests for wiki/app's Search (Key invariant 3, FR10): a THIN
// delegation to search/app.Search's own execute call, dropping only the
// non-wire `plan` field.
import { describe, expect, it, vi } from "vitest";

import { Search } from "./search.js";
import type { QueryContext, SearchQueryPort } from "./ports.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "tenant-a",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
  includeExpired: false,
};

describe("Search — thin delegation to search/app.Search", () => {
  it("passes query/queryContext/opts through verbatim", async () => {
    const execute = vi.fn(async () => ({
      results: [],
      nextCursor: undefined,
      plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } },
    }));
    const search = new Search({ search: { execute } as SearchQueryPort });

    await search.execute("pricing", QUERY_CONTEXT, { limit: 10 });

    expect(execute).toHaveBeenCalledWith("pricing", QUERY_CONTEXT, { limit: 10 });
  });

  it("returns results/nextCursor from search/app.Search but drops the internal plan field", async () => {
    const scoredResult = {
      ref: { type: "chunk", id: "c1" },
      content: "x",
      score: 1,
      factContext: null,
      summary: null,
      matchedExcerpt: null,
      conflictFlag: null,
    };
    const execute = vi.fn(async () => ({
      results: [scoredResult],
      nextCursor: "cursor-1",
      plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } },
    }));
    const search = new Search({ search: { execute } as SearchQueryPort });

    const result = await search.execute("pricing", QUERY_CONTEXT, {});

    expect(result).toEqual({ results: [scoredResult], nextCursor: "cursor-1" });
    expect(result).not.toHaveProperty("plan");
  });
});
