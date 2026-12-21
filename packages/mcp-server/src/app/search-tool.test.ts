import { InvalidCursorError } from "@knowhow/search";
import { describe, expect, it, vi } from "vitest";

import { McpToolError } from "../domain/errors.js";
import { handleSearchTool, MAX_SEARCH_QUERY_LENGTH } from "./search-tool.js";
import type { SearchQueryPort } from "./ports.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };

const sampleFactContext = {
  scopes: ["global"],
  assertedAt: "2026-01-01T00:00:00.000Z",
  effectiveFrom: null,
  effectiveUntil: null,
  recurrence: null,
  epistemicStatus: "stated" as const,
  trustTier: 1 as const,
  sensitivity: "internal" as const,
  environment: null,
  region: null,
  components: [],
};

function fakeSearch(executeImpl: SearchQueryPort["execute"]): SearchQueryPort {
  return { execute: executeImpl };
}

describe("handleSearchTool", () => {
  it("maps a successful result to the wire shape, rendering refs and fact_context", async () => {
    const fake = fakeSearch(async () => ({
      results: [
        {
          ref: { type: "chunk", id: "c1" },
          content: "hello",
          score: 0.9,
          factContext: sampleFactContext,
          summary: null,
          matchedExcerpt: null,
          conflictFlag: null,
        },
      ],
      nextCursor: "cursor-abc",
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));

    const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });

    expect(result).toEqual({
      results: [
        {
          ref: "chunk:c1",
          content: "hello",
          score: 0.9,
          fact_context: {
            scopes: ["global"],
            asserted_at: "2026-01-01T00:00:00.000Z",
            effective_from: null,
            effective_until: null,
            recurrence: null,
            epistemic_status: "stated",
            trust_tier: 1,
            sensitivity: "internal",
            environment: null,
            region: null,
            components: [],
          },
          conflict_flag: null,
          related_entities: undefined,
          // docs/plans/plan-axi-mcp-adaptation.md Phase 1 — "hello" is well
          // under the 500-char preview threshold, so content is unmodified
          // and no suggested_next hints apply.
          content_truncated: false,
          content_full_length: 5,
          suggested_next: [],
        },
      ],
      next_cursor: "cursor-abc",
      has_more: true,
    });
  });

  it("maps a populated conflictFlag to the wire conflict_flag shape (spec-reconciliation.md decision 6)", async () => {
    const fake = fakeSearch(async () => ({
      results: [
        {
          ref: { type: "chunk", id: "c1" },
          content: "the API timeout is 30s",
          score: 0.9,
          factContext: sampleFactContext,
          summary: null,
          matchedExcerpt: null,
          conflictFlag: {
            conflictsWith: { type: "chunk" as const, id: "c2" },
            detectedAt: "2026-08-01T00:00:00.000Z",
          },
        },
      ],
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));

    const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });

    expect(result.results[0]?.conflict_flag).toEqual({
      conflicts_with: { ref: "chunk:c2" },
      detected_at: "2026-08-01T00:00:00.000Z",
    });
  });

  it("renders next_cursor as null (not undefined) when nothing more remains", async () => {
    const fake = fakeSearch(async () => ({ results: [], plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } } }));
    const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
    expect(result.next_cursor).toBeNull();
  });

  it("maps related_entities when present on a result", async () => {
    const fake = fakeSearch(async () => ({
      results: [
        {
          ref: { type: "chunk", id: "c1" },
          content: "hello",
          score: 0.5,
          factContext: null,
          summary: null,
          matchedExcerpt: null,
          conflictFlag: null,
          relatedEntities: [{ entity: { id: "e1", name: "Widget", type: "product" }, rel: "mentions" }],
        },
      ],
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));

    const result = await handleSearchTool({ query: "hi", include_related: true }, identity, { search: fake, compactFactContextEnabled: false });
    expect(result.results[0]?.related_entities).toEqual([{ ref: "entity:e1", name: "Widget", type: "product", rel: "mentions" }]);
  });

  it("defaults limit to 10 and passes it through to the port", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi" }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ limit: 10 }));
  });

  it("defaults includeRelated to false when include_related is omitted", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi" }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ includeRelated: false }));
  });

  it("forwards includeRelated:false to the port when include_related is explicitly false", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi", include_related: false }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ includeRelated: false }));
  });

  it("forwards includeRelated:true to the port when include_related is true", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi", include_related: true }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ includeRelated: true }));
  });

  it.each([0, -1, 51, 3.5])("rejects an out-of-range limit (%s) as INVALID_ARGUMENT without calling the port", async (limit) => {
    const execute = vi.fn();
    await expect(handleSearchTool({ query: "hi", limit }, identity, { search: { execute }, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects limit 0 with the exact message text (boundary is exclusive of MIN_LIMIT - 1, not inclusive)", async () => {
    const execute = vi.fn();
    await expect(handleSearchTool({ query: "hi", limit: 0 }, identity, { search: { execute }, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "limit must be an integer between 1 and 50 (got 0)",
    });
  });

  it("accepts the minimum boundary limit (1) without throwing and forwards it unchanged to the port", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi", limit: 1 }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ limit: 1 }));
  });

  it("accepts the maximum boundary limit (50) without throwing and forwards it unchanged to the port", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    await handleSearchTool({ query: "hi", limit: 50 }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith("hi", expect.anything(), expect.objectContaining({ limit: 50 }));
  });

  it("rejects a query exceeding MAX_SEARCH_QUERY_LENGTH as INVALID_ARGUMENT without calling the port", async () => {
    const execute = vi.fn();
    const tooLong = "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1);
    await expect(handleSearchTool({ query: tooLong }, identity, { search: { execute }, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: `query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters (got ${tooLong.length})`,
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("accepts a query exactly at MAX_SEARCH_QUERY_LENGTH (boundary, not off-by-one)", async () => {
    const execute = vi.fn(async () => ({ results: [], plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false } as const, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } } }));
    const atLimit = "a".repeat(MAX_SEARCH_QUERY_LENGTH);
    await handleSearchTool({ query: atLimit }, identity, { search: { execute }, compactFactContextEnabled: false });
    expect(execute).toHaveBeenCalledWith(atLimit, expect.anything(), expect.anything());
  });

  it("maps a malformed cursor (InvalidCursorError) to INVALID_ARGUMENT", async () => {
    const fake = fakeSearch(async () => {
      throw new InvalidCursorError("bad base64");
    });

    await expect(handleSearchTool({ query: "hi", cursor: "garbage" }, identity, { search: fake, compactFactContextEnabled: false })).rejects.toBeInstanceOf(
      McpToolError,
    );
    await expect(handleSearchTool({ query: "hi", cursor: "garbage" }, identity, { search: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("maps a malformed cursor to the exact INVALID_ARGUMENT message text, preserving the underlying cause message", async () => {
    const fake = fakeSearch(async () => {
      throw new InvalidCursorError("bad base64");
    });

    await expect(handleSearchTool({ query: "hi", cursor: "garbage" }, identity, { search: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "malformed cursor: invalid or tampered cursor: bad base64",
    });
  });

  it("propagates a non-cursor failure (e.g. SearchUnavailable) rather than swallowing it into a tool error code", async () => {
    class FakeSearchUnavailable extends Error {}
    const fake = fakeSearch(async () => {
      throw new FakeSearchUnavailable("indexQuery down");
    });

    await expect(handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false })).rejects.toBeInstanceOf(FakeSearchUnavailable);
  });

  it("never lets a caller-supplied tenant_id/access_level in query_context reach the underlying port call", async () => {
    // The dedicated forged-argument test at the tool-handler level (in
    // addition to domain/query-context.test.ts's lower-level unit) —
    // docs/plans/plan-phase-4.md item 4's mandatory test.
    const execute = vi.fn<SearchQueryPort["execute"]>(async () => ({
      results: [],
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));
    const attackerIdentity = { tenantId: "real-tenant", accessLevel: "public" as const };

    await handleSearchTool(
      {
        query: "hi",
        // Deliberately forged wire input a real attacker would send — typed
        // as `unknown` on `WireQueryContext` precisely so it type-checks but
        // is never read by `buildQueryContext`.
        query_context: { tenant_id: "attacker-tenant", access_level: "confidential" },
      },
      attackerIdentity,
      { search: { execute }, compactFactContextEnabled: false },
    );

    const passedQueryContext = execute.mock.calls[0]?.[1] as { tenantId: string; accessLevel: string };
    expect(passedQueryContext.tenantId).toBe("real-tenant");
    expect(passedQueryContext.accessLevel).toBe("public");
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4) —
  // dedicated tool-handler-level test (in addition to
  // domain/query-context.test.ts's lower-level unit), same convention as the
  // forged-tenant-id test above: a caller sending a non-conforming
  // query_context.components never reaches the search port at all.
  it("rejects an invalid query_context.components before ever calling search.execute", async () => {
    const execute = vi.fn<SearchQueryPort["execute"]>(async () => ({
      results: [],
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));

    await expect(
      handleSearchTool(
        { query: "hi", query_context: { components: "not-an-array" } },
        identity,
        { search: { execute }, compactFactContextEnabled: false },
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(execute).not.toHaveBeenCalled();
  });

  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A6) — "Observability & rollback": inference outcome +
  // widening are logged at this adapter-facing layer, the named source of
  // spec-search.md's inference-fallback-rate/inference-widened-rate watch
  // signals. The logging IS the contract here (rule-testing rule 2's
  // interaction exception), so it gets its own dedicated assertion.
  describe("inference outcome observability (Decision D3)", () => {
    it("logs the inference outcome and widened flag from result.plan.inference", async () => {
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        const fake = fakeSearch(async () => ({
          results: [],
          plan: { strategy: "hyde", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "inferred", widened: true, componentsApplied: false } },
        }));

        await handleSearchTool({ query: "what were the december rules" }, identity, { search: fake, compactFactContextEnabled: false });

        expect(infoSpy).toHaveBeenCalledWith("mcp-server: search inference outcome", {
          outcome: "inferred",
          widened: true,
        });
      } finally {
        infoSpy.mockRestore();
      }
    });

    it("logs outcome: nothing, widened: false for a plain (non-inferring) request", async () => {
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        const fake = fakeSearch(async () => ({
          results: [],
          plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
        }));

        await handleSearchTool({ query: "getUserById" }, identity, { search: fake, compactFactContextEnabled: false });

        expect(infoSpy).toHaveBeenCalledWith("mcp-server: search inference outcome", {
          outcome: "nothing",
          widened: false,
        });
      } finally {
        infoSpy.mockRestore();
      }
    });
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 1 (spec-axi.md R3.1/R4.1/
  // R5.1-R5.3) — has_more, content_truncated/content_full_length, and
  // suggested_next, always present on every result per G2.
  describe("has_more / content-truncation metadata / suggested_next (Phase 1)", () => {
    it("sets has_more: true when result.nextCursor is set", async () => {
      const fake = fakeSearch(async () => ({
        results: [],
        nextCursor: "c1",
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      expect(result.has_more).toBe(true);
    });

    it("sets has_more: false when result.nextCursor is omitted", async () => {
      const fake = fakeSearch(async () => ({
        results: [],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      expect(result.has_more).toBe(false);
    });

    it("truncates content over the preview threshold and reports content_truncated: true with the untruncated fullLength", async () => {
      const longContent = "x".repeat(600);
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: longContent,
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      const item = result.results[0]!;
      expect(item.content_truncated).toBe(true);
      expect(item.content_full_length).toBe(600);
      expect(item.content).toHaveLength(500);
      expect(item.content).not.toBe(longContent);
    });

    // plan-workstream-4.md A7: aggregate (summary) results go through the same preview.
    it("truncates a summary result's content exactly like a chunk's (aggregate A7)", async () => {
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "summary", id: "00000000-0000-4000-8000-000000000001" },
            content: "y".repeat(5000),
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      const item = result.results[0]!;
      expect(item.ref).toBe("summary:00000000-0000-4000-8000-000000000001");
      expect(item.content_truncated).toBe(true);
      expect(item.content_full_length).toBe(5000);
      expect(item.content).toHaveLength(500);
    });

    it("leaves content under the preview threshold unmodified and reports content_truncated: false, content_full_length always present", async () => {
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "short content",
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      const item = result.results[0]!;
      expect(item.content_truncated).toBe(false);
      expect(item.content_full_length).toBe("short content".length);
      expect(item.content).toBe("short content");
    });

    it("includes a suggested_next fetch hint when content is truncated", async () => {
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "x".repeat(600),
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      expect(result.results[0]?.suggested_next).toEqual([
        { action: "fetch", ref: "chunk:c1", reason: expect.any(String) },
      ]);
    });

    it("includes a suggested_next related hint when the result carries related_entities", async () => {
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "short",
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
            relatedEntities: [{ entity: { id: "e1", name: "Widget", type: "product" }, rel: "mentions" }],
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi", include_related: true }, identity, { search: fake, compactFactContextEnabled: false });
      expect(result.results[0]?.suggested_next).toEqual([
        { action: "related", ref: "chunk:c1", reason: expect.any(String) },
      ]);
    });

    it("suggested_next is an empty array (never omitted) when neither truncation nor related_entities apply", async () => {
      const fake = fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "short",
            score: 0.9,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));

      const result = await handleSearchTool({ query: "hi" }, identity, { search: fake, compactFactContextEnabled: false });
      expect(result.results[0]?.suggested_next).toEqual([]);
    });
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1-R2.3) —
  // the plan's own "Tests" note requires all FOUR combinations of
  // compactFactContextEnabled x full_context, not just three: the fourth
  // (flag off + full_context: true, still full) is the one combination that
  // actually exercises `useCompact`'s exact boolean expression
  // (`compactFactContextEnabled && input.full_context !== true`) rather than
  // some other short-circuit that would happen to pass the other three.
  describe("compact fact_context + full_context escape hatch (Phase 2)", () => {
    function fakeSearchWithFactContext() {
      return fakeSearch(async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "hello",
            score: 0.9,
            factContext: sampleFactContext,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }));
    }

    const fullFactContext = {
      scopes: ["global"],
      asserted_at: "2026-01-01T00:00:00.000Z",
      effective_from: null,
      effective_until: null,
      recurrence: null,
      epistemic_status: "stated",
      trust_tier: 1,
      sensitivity: "internal",
      environment: null,
      region: null,
      components: [],
    };

    const compactFactContext = {
      trust_tier: 1,
      sensitivity: "internal",
      epistemic_status: "stated",
      scopes: ["global"],
    };

    it("flag off + no full_context => full fact_context (byte-identical regression, pre-Phase-2 behavior)", async () => {
      const result = await handleSearchTool({ query: "hi" }, identity, {
        search: fakeSearchWithFactContext(),
        compactFactContextEnabled: false,
      });
      expect(result.results[0]?.fact_context).toEqual(fullFactContext);
    });

    it("flag on + no full_context => compact fact_context (the new default)", async () => {
      const result = await handleSearchTool({ query: "hi" }, identity, {
        search: fakeSearchWithFactContext(),
        compactFactContextEnabled: true,
      });
      expect(result.results[0]?.fact_context).toEqual(compactFactContext);
    });

    it("flag on + full_context: true => full fact_context (the explicit expansion escape hatch)", async () => {
      const result = await handleSearchTool({ query: "hi", full_context: true }, identity, {
        search: fakeSearchWithFactContext(),
        compactFactContextEnabled: true,
      });
      expect(result.results[0]?.fact_context).toEqual(fullFactContext);
    });

    // The fourth combination the plan's Tests note specifically calls out:
    // the flag being OFF already means full output regardless of what the
    // caller asks for — proving `useCompact` is
    // `compactFactContextEnabled && input.full_context !== true`, not some
    // other expression (e.g. one that reacts to full_context regardless of
    // the flag) that would happen to pass the other three combinations too.
    it("flag off + full_context: true => STILL full fact_context (proves the exact boolean expression, not just a 3-combination check)", async () => {
      const result = await handleSearchTool({ query: "hi", full_context: true }, identity, {
        search: fakeSearchWithFactContext(),
        compactFactContextEnabled: false,
      });
      expect(result.results[0]?.fact_context).toEqual(fullFactContext);
    });

    // Observability & rollback (Phase 2) — mcp_full_context_requests_total's
    // increment condition: fires on an explicit full_context: true,
    // regardless of compactFactContextEnabled's own state (the counter's own
    // doc comment on McpServerDeps.onFullContextRequested has the full
    // rationale), and never fires when full_context is omitted/false.
    describe("onFullContextRequested callback (Observability & rollback)", () => {
      it("calls onFullContextRequested when full_context: true is supplied", async () => {
        const onFullContextRequested = vi.fn();
        await handleSearchTool({ query: "hi", full_context: true }, identity, {
          search: fakeSearchWithFactContext(),
          compactFactContextEnabled: true,
          onFullContextRequested,
        });
        expect(onFullContextRequested).toHaveBeenCalledTimes(1);
      });

      it("calls onFullContextRequested even when compactFactContextEnabled is off (the counter tracks caller intent, not the resulting shape)", async () => {
        const onFullContextRequested = vi.fn();
        await handleSearchTool({ query: "hi", full_context: true }, identity, {
          search: fakeSearchWithFactContext(),
          compactFactContextEnabled: false,
          onFullContextRequested,
        });
        expect(onFullContextRequested).toHaveBeenCalledTimes(1);
      });

      it("never calls onFullContextRequested when full_context is omitted", async () => {
        const onFullContextRequested = vi.fn();
        await handleSearchTool({ query: "hi" }, identity, {
          search: fakeSearchWithFactContext(),
          compactFactContextEnabled: true,
          onFullContextRequested,
        });
        expect(onFullContextRequested).not.toHaveBeenCalled();
      });

      it("never calls onFullContextRequested when full_context is explicitly false", async () => {
        const onFullContextRequested = vi.fn();
        await handleSearchTool({ query: "hi", full_context: false }, identity, {
          search: fakeSearchWithFactContext(),
          compactFactContextEnabled: true,
          onFullContextRequested,
        });
        expect(onFullContextRequested).not.toHaveBeenCalled();
      });

      it("tolerates a missing onFullContextRequested callback (optional dep)", async () => {
        await expect(
          handleSearchTool({ query: "hi", full_context: true }, identity, {
            search: fakeSearchWithFactContext(),
            compactFactContextEnabled: true,
          }),
        ).resolves.toBeDefined();
      });

      it("does NOT call onFullContextRequested when the underlying query fails (code-review finding — the counter must only track successful full_context requests, not inflate on a call that errors)", async () => {
        const onFullContextRequested = vi.fn();
        const failingSearch = fakeSearch(async () => {
          throw new InvalidCursorError("bad base64");
        });
        await expect(
          handleSearchTool({ query: "hi", full_context: true, cursor: "garbage" }, identity, {
            search: failingSearch,
            compactFactContextEnabled: true,
            onFullContextRequested,
          }),
        ).rejects.toBeInstanceOf(McpToolError);
        expect(onFullContextRequested).not.toHaveBeenCalled();
      });
    });
  });
});

describe("handleSearchTool conventions profile pointer (R23)", () => {
  const PROFILE = "99999999-9999-9999-9999-999999999999";
  const searchWith = (profilePointers?: Record<string, string>) =>
    fakeSearch(async () => ({
      results: [
        { ref: { type: "chunk", id: "c1" }, content: "x", score: 0.9, factContext: sampleFactContext, summary: null, matchedExcerpt: null, conflictFlag: null },
        { ref: { type: "summary", id: "s1" }, content: "y", score: 0.5, factContext: sampleFactContext, summary: null, matchedExcerpt: null, conflictFlag: null },
      ],
      ...(profilePointers ? { profilePointers } : {}),
      plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
    }));

  it("emits a fetch pointer to the profile document on the code hit only, when the flag is on", async () => {
    const out = await handleSearchTool({ query: "q" }, identity, { search: searchWith({ "chunk:c1": PROFILE }), compactFactContextEnabled: false, conventionsEnabled: true });
    expect(out.results[0]!.suggested_next).toMatchObject([{ action: "fetch", ref: `doc:${PROFILE}` }]);
    expect(out.results[1]!.suggested_next).toEqual([]);
  });

  it("emits no pointer with the flag off or undefined, even if search returned one", async () => {
    for (const conventionsEnabled of [false, undefined]) {
      const out = await handleSearchTool({ query: "q" }, identity, { search: searchWith({ "chunk:c1": PROFILE }), compactFactContextEnabled: false, conventionsEnabled });
      expect(out.results[0]!.suggested_next).toEqual([]);
    }
  });

  it("emits no pointer when search returned none", async () => {
    const out = await handleSearchTool({ query: "q" }, identity, { search: searchWith(), compactFactContextEnabled: false, conventionsEnabled: true });
    expect(out.results[0]!.suggested_next).toEqual([]);
  });
});
