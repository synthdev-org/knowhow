import { GetRelated, InvalidRefError, NOT_FOUND, ambiguousReference } from "@knowhow/search";
import { describe, expect, it, vi } from "vitest";

import { handleRelatedTool } from "./related-tool.js";
import type { GetRelatedQueryPort } from "./ports.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };

function fakeGetRelated(executeImpl: GetRelatedQueryPort["execute"]): GetRelatedQueryPort {
  return { execute: executeImpl };
}

describe("handleRelatedTool", () => {
  it("maps a successful RelatedResult to the wire shape", async () => {
    const fake = fakeGetRelated(async () => ({
      entity: { id: "e1", name: "Widget", type: "product", metadata: {} },
      related: [
        {
          entity: { id: "e2", name: "Gadget", type: "product", metadata: {} },
          rel: "depends_on",
          weight: 0.8,
          pathDepth: 1,
          factContext: null,
        },
      ],
    }));

    const result = await handleRelatedTool({ entity_ref: "entity:e1" }, identity, { getRelated: fake, compactFactContextEnabled: false });

    expect(result).toEqual({
      entity: { ref: "entity:e1", name: "Widget", type: "product" },
      related: [
        {
          entity: { ref: "entity:e2", name: "Gadget", type: "product" },
          rel: "depends_on",
          weight: 0.8,
          path_depth: 1,
          fact_context: null,
        },
      ],
    });
  });

  it("maps a resolved-but-empty traversal to an empty related array, not NOT_FOUND (seam D)", async () => {
    const fake = fakeGetRelated(async () => ({ entity: { id: "e1", name: "Widget", type: "product", metadata: {} }, related: [] }));
    const result = await handleRelatedTool({ entity_ref: "entity:e1" }, identity, { getRelated: fake, compactFactContextEnabled: false });
    expect(result.related).toEqual([]);
  });

  it("maps 0-resolved-entities NotFound (Phase 4's degraded default, no entities table yet) to NOT_FOUND", async () => {
    const fake = fakeGetRelated(async () => NOT_FOUND);
    await expect(handleRelatedTool({ entity_ref: "entity:e1" }, identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'entity "entity:e1" not found',
    });
  });

  it("maps a multi-candidate resolution to AMBIGUOUS_REFERENCE with rendered candidates", async () => {
    const fake = fakeGetRelated(async () =>
      ambiguousReference([
        { id: "e1", name: "Acme", type: "org", metadata: {} },
        { id: "e2", name: "Acme", type: "person", metadata: {} },
      ]),
    );

    await expect(handleRelatedTool({ entity_ref: "Acme" }, identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "AMBIGUOUS_REFERENCE",
      message: 'entity_ref "Acme" is ambiguous across multiple entity types',
      details: {
        candidates: [
          { ref: "entity:e1", type: "org" },
          { ref: "entity:e2", type: "person" },
        ],
      },
    });
  });

  it("maps INVALID_ARGUMENT for a malformed entity: ref", async () => {
    const fake = fakeGetRelated(async () => {
      throw new InvalidRefError("entity:", "entity: ref is missing its id");
    });
    await expect(handleRelatedTool({ entity_ref: "entity:" }, identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("lets a non-InvalidRefError failure from the port propagate unchanged, not wrapped as INVALID_ARGUMENT", async () => {
    const portFailure = new Error("backend unavailable");
    const fake = fakeGetRelated(async () => {
      throw portFailure;
    });
    await expect(handleRelatedTool({ entity_ref: "entity:e1" }, identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toBe(portFailure);
  });

  it.each([0, -1, 6, 1.5])("rejects an out-of-range depth (%s) as INVALID_ARGUMENT without calling the port", async (depth) => {
    const execute = vi.fn();
    await expect(handleRelatedTool({ entity_ref: "entity:e1", depth }, identity, { getRelated: { execute }, compactFactContextEnabled: false })).rejects.toMatchObject(
      { code: "INVALID_ARGUMENT" },
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects depth 6 with the exact out-of-range message text", async () => {
    const execute = vi.fn();
    await expect(
      handleRelatedTool({ entity_ref: "entity:e1", depth: 6 }, identity, { getRelated: { execute }, compactFactContextEnabled: false }),
    ).rejects.toMatchObject({
      message: "depth must be an integer between 1 and 5 (got 6)",
    });
  });

  it("accepts depth at the MIN_DEPTH boundary (1) and passes it through to the port", async () => {
    const execute = vi.fn(async () => NOT_FOUND);
    await handleRelatedTool({ entity_ref: "entity:e1", depth: 1 }, identity, { getRelated: { execute }, compactFactContextEnabled: false }).catch(
      () => undefined,
    );
    expect(execute).toHaveBeenCalledWith("entity:e1", undefined, 1, undefined, expect.anything());
  });

  it("accepts depth at the MAX_DEPTH boundary (5) and passes it through to the port", async () => {
    const execute = vi.fn(async () => NOT_FOUND);
    await handleRelatedTool({ entity_ref: "entity:e1", depth: 5 }, identity, { getRelated: { execute }, compactFactContextEnabled: false }).catch(
      () => undefined,
    );
    expect(execute).toHaveBeenCalledWith("entity:e1", undefined, 5, undefined, expect.anything());
  });

  it("defaults depth to 1 and passes entity_type through for disambiguation", async () => {
    const execute = vi.fn(async () => NOT_FOUND);
    await handleRelatedTool({ entity_ref: "Acme", entity_type: "org" }, identity, { getRelated: { execute }, compactFactContextEnabled: false }).catch(
      () => undefined,
    );
    expect(execute).toHaveBeenCalledWith("Acme", "org", 1, undefined, expect.anything());
  });

  it("accepts a bare name disambiguated by entity_type down to exactly one real match, returning a full related result (Layer 4c's resolveEntity 1-match path through the full mcp-server surface)", async () => {
    const execute = vi.fn<GetRelatedQueryPort["execute"]>(async () => ({
      entity: { id: "bob-concept-id", name: "Bob", type: "concept", metadata: {} },
      related: [],
    }));

    const result = await handleRelatedTool({ entity_ref: "Bob", entity_type: "concept" }, identity, {
      getRelated: { execute },
      compactFactContextEnabled: false,
    });

    expect(execute).toHaveBeenCalledWith("Bob", "concept", 1, undefined, expect.anything());
    expect(result).toEqual({ entity: { ref: "entity:bob-concept-id", name: "Bob", type: "concept" }, related: [] });
  });

  it("never lets a caller-supplied tenant_id/access_level reach the underlying port call", async () => {
    const execute = vi.fn<GetRelatedQueryPort["execute"]>(async () => NOT_FOUND);
    const attackerIdentity = { tenantId: "real-tenant", accessLevel: "public" as const };

    await handleRelatedTool(
      { entity_ref: "entity:e1", query_context: { tenant_id: "attacker-tenant", access_level: "confidential" } },
      attackerIdentity,
      { getRelated: { execute }, compactFactContextEnabled: false },
    ).catch(() => undefined);

    const passedQueryContext = execute.mock.calls[0]?.[4] as { tenantId: string; accessLevel: string };
    expect(passedQueryContext.tenantId).toBe("real-tenant");
    expect(passedQueryContext.accessLevel).toBe("public");
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1-R2.3) —
  // same FOUR-combination matrix as search-tool.test.ts's own Phase 2 suite
  // (see that file's describe block for the full rationale on why all four,
  // not three).
  describe("compact fact_context + full_context escape hatch (Phase 2)", () => {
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

    function fakeGetRelatedWithFactContext(): GetRelatedQueryPort {
      return fakeGetRelated(async () => ({
        entity: { id: "e1", name: "Widget", type: "product", metadata: {} },
        related: [
          {
            entity: { id: "e2", name: "Gadget", type: "product", metadata: {} },
            rel: "depends_on",
            weight: 0.8,
            pathDepth: 1,
            factContext: sampleFactContext,
          },
        ],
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
      const result = await handleRelatedTool({ entity_ref: "entity:e1" }, identity, {
        getRelated: fakeGetRelatedWithFactContext(),
        compactFactContextEnabled: false,
      });
      expect(result.related[0]?.fact_context).toEqual(fullFactContext);
    });

    it("flag on + no full_context => compact fact_context (the new default)", async () => {
      const result = await handleRelatedTool({ entity_ref: "entity:e1" }, identity, {
        getRelated: fakeGetRelatedWithFactContext(),
        compactFactContextEnabled: true,
      });
      expect(result.related[0]?.fact_context).toEqual(compactFactContext);
    });

    it("flag on + full_context: true => full fact_context (the explicit expansion escape hatch)", async () => {
      const result = await handleRelatedTool({ entity_ref: "entity:e1", full_context: true }, identity, {
        getRelated: fakeGetRelatedWithFactContext(),
        compactFactContextEnabled: true,
      });
      expect(result.related[0]?.fact_context).toEqual(fullFactContext);
    });

    // The fourth combination: the flag being OFF already means full output
    // regardless of what the caller asks for — see search-tool.test.ts's
    // equivalent test for the full rationale.
    it("flag off + full_context: true => STILL full fact_context (proves the exact boolean expression, not just a 3-combination check)", async () => {
      const result = await handleRelatedTool({ entity_ref: "entity:e1", full_context: true }, identity, {
        getRelated: fakeGetRelatedWithFactContext(),
        compactFactContextEnabled: false,
      });
      expect(result.related[0]?.fact_context).toEqual(fullFactContext);
    });

    describe("onFullContextRequested callback (Observability & rollback)", () => {
      it("calls onFullContextRequested when full_context: true is supplied", async () => {
        const onFullContextRequested = vi.fn();
        await handleRelatedTool({ entity_ref: "entity:e1", full_context: true }, identity, {
          getRelated: fakeGetRelatedWithFactContext(),
          compactFactContextEnabled: true,
          onFullContextRequested,
        });
        expect(onFullContextRequested).toHaveBeenCalledTimes(1);
      });

      it("calls onFullContextRequested even when compactFactContextEnabled is off (the counter tracks caller intent, not the resulting shape)", async () => {
        const onFullContextRequested = vi.fn();
        await handleRelatedTool({ entity_ref: "entity:e1", full_context: true }, identity, {
          getRelated: fakeGetRelatedWithFactContext(),
          compactFactContextEnabled: false,
          onFullContextRequested,
        });
        expect(onFullContextRequested).toHaveBeenCalledTimes(1);
      });

      it("never calls onFullContextRequested when full_context is omitted", async () => {
        const onFullContextRequested = vi.fn();
        await handleRelatedTool({ entity_ref: "entity:e1" }, identity, {
          getRelated: fakeGetRelatedWithFactContext(),
          compactFactContextEnabled: true,
          onFullContextRequested,
        });
        expect(onFullContextRequested).not.toHaveBeenCalled();
      });

      it("does NOT call onFullContextRequested when the entity resolves to NOT_FOUND (code-review finding — the counter must only track successful full_context requests, not inflate on a call that errors)", async () => {
        const onFullContextRequested = vi.fn();
        const fake = fakeGetRelated(async () => NOT_FOUND);
        await expect(
          handleRelatedTool({ entity_ref: "entity:e1", full_context: true }, identity, {
            getRelated: fake,
            compactFactContextEnabled: true,
            onFullContextRequested,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(onFullContextRequested).not.toHaveBeenCalled();
      });
    });
  });

  it.each(["summary:3fa85f64-5717-4562-b3fc-2c963f66afa6", "community:3fa85f64-5717-4562-b3fc-2c963f66afa6"])(
    "rejects aggregate ref %s as INVALID_ARGUMENT without touching the index (R-10)",
    async (entity_ref) => {
      const resolveEntity = vi.fn(async () => []);
      const indexQuery = { resolveEntity } as unknown as ConstructorParameters<typeof GetRelated>[0]["indexQuery"];
      await expect(
        handleRelatedTool({ entity_ref }, identity, { getRelated: new GetRelated({ indexQuery }), compactFactContextEnabled: false }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(resolveEntity).not.toHaveBeenCalled();
    },
  );
});
