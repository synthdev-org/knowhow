import { InvalidRefError, NOT_FOUND } from "@knowhow/search";
import { describe, expect, it, vi } from "vitest";

import { handleFetchTool } from "./fetch-tool.js";
import type { GetRefQueryPort } from "./ports.js";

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

function fakeGetRef(executeImpl: GetRefQueryPort["execute"]): GetRefQueryPort {
  return { execute: executeImpl };
}

describe("handleFetchTool", () => {
  it("maps a DocumentDetail to its wire shape", async () => {
    const fake = fakeGetRef(async () => ({
      ref: { type: "document", id: "d1" },
      title: "Runbook",
      source: "confluence",
      sourceURL: "https://example.com/x",
      content: "body",
      updatedAt: "2026-01-01T00:00:00.000Z",
      conflictFlag: null,
    }));

    const result = await handleFetchTool({ ref: "doc:d1" }, identity, { getRef: fake });

    expect(result).toEqual({
      ref: "doc:d1",
      title: "Runbook",
      source: "confluence",
      source_url: "https://example.com/x",
      content: "body",
      updated_at: "2026-01-01T00:00:00.000Z",
      conflict_flag: null,
    });
  });

  it("maps a ChunkDetail to its wire shape, including fact_context", async () => {
    const fake = fakeGetRef(async () => ({
      ref: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "chunk body",
      factContext: null,
      summary: "a summary",
      conflictFlag: null,
    }));

    const result = await handleFetchTool({ ref: "chunk:c1" }, identity, { getRef: fake });

    expect(result).toEqual({
      ref: "chunk:c1",
      document_ref: "doc:d1",
      content: "chunk body",
      fact_context: null,
      summary: "a summary",
      conflict_flag: null,
    });
  });

  it("maps a ChunkDetail's populated conflictFlag to the wire conflict_flag shape (spec-reconciliation.md decision 6)", async () => {
    const fake = fakeGetRef(async () => ({
      ref: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "chunk body",
      factContext: null,
      summary: "a summary",
      conflictFlag: {
        conflictsWith: { type: "proposition" as const, id: "p2" },
        detectedAt: "2026-08-01T00:00:00.000Z",
      },
    }));

    const result = await handleFetchTool({ ref: "chunk:c1" }, identity, { getRef: fake });

    expect(result).toMatchObject({
      conflict_flag: { conflicts_with: { ref: "prop:p2" }, detected_at: "2026-08-01T00:00:00.000Z" },
    });
  });

  it("maps a PropositionDetail to its wire shape", async () => {
    const fake = fakeGetRef(async () => ({
      ref: { type: "proposition", id: "p1" },
      chunkRef: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "prop body",
      factContext: null,
      conflictFlag: null,
    }));

    const result = await handleFetchTool({ ref: "prop:p1" }, identity, { getRef: fake });

    expect(result).toEqual({
      ref: "prop:p1",
      chunk_ref: "chunk:c1",
      document_ref: "doc:d1",
      content: "prop body",
      fact_context: null,
      conflict_flag: null,
    });
  });

  it("maps NOT_FOUND for an absent doc:/chunk: ref", async () => {
    const fake = fakeGetRef(async () => NOT_FOUND);
    await expect(handleFetchTool({ ref: "doc:missing" }, identity, { getRef: fake })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("maps NOT_FOUND for a valid-prefix prop: ref that degrades to empty (propositions not yet populated)", async () => {
    // docs/plans/plan-phase-4.md item 2: a `prop:` ref is a VALID prefix and
    // must NOT be INVALID_ARGUMENT — it degrades to NOT_FOUND via
    // getDetail -> null, exactly like an absent doc:/chunk: ref.
    const fake = fakeGetRef(async () => NOT_FOUND);
    await expect(handleFetchTool({ ref: "prop:anything" }, identity, { getRef: fake })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("maps INVALID_ARGUMENT for an entity: ref (never fetchable via knowhow_fetch)", async () => {
    const fake = fakeGetRef(async () => {
      throw new InvalidRefError("entity:e1", "entities are not fetchable via GetRef");
    });
    await expect(handleFetchTool({ ref: "entity:e1" }, identity, { getRef: fake })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("maps INVALID_ARGUMENT for an unrecognized ref prefix", async () => {
    const fake = fakeGetRef(async () => {
      throw new InvalidRefError("bogus:1", 'unrecognized ref prefix "bogus"');
    });
    await expect(handleFetchTool({ ref: "bogus:1" }, identity, { getRef: fake })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("propagates a non-InvalidRefError failure untouched", async () => {
    class FakeIndexQueryUnavailable extends Error {}
    const fake = fakeGetRef(async () => {
      throw new FakeIndexQueryUnavailable("down");
    });
    await expect(handleFetchTool({ ref: "doc:d1" }, identity, { getRef: fake })).rejects.toBeInstanceOf(
      FakeIndexQueryUnavailable,
    );
  });

  it("never lets a caller-supplied tenant_id/access_level reach the underlying port call", async () => {
    const execute = vi.fn<GetRefQueryPort["execute"]>(async () => NOT_FOUND);
    const attackerIdentity = { tenantId: "real-tenant", accessLevel: "public" as const };

    await handleFetchTool(
      { ref: "doc:d1", query_context: { tenant_id: "attacker-tenant", access_level: "confidential" } },
      attackerIdentity,
      { getRef: { execute } },
    ).catch(() => undefined);

    const passedQueryContext = execute.mock.calls[0]?.[1] as { tenantId: string; accessLevel: string };
    expect(passedQueryContext.tenantId).toBe("real-tenant");
    expect(passedQueryContext.accessLevel).toBe("public");
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.2) —
  // `handleFetchTool`'s own deps type (`{ getRef: GetRefQueryPort }`,
  // fetch-tool.ts) deliberately has no `compactFactContextEnabled`/
  // `full_context`-related field at all — this file is NOT touched by
  // Phase 2 (plan's own instruction). Proven here both at the type level
  // (this cast is the only way to even attach a stray flag, since the real
  // param type rejects the property outright) and the runtime level (the
  // full shape comes back regardless): `knowhow_fetch` always returns the
  // full fact_context shape unconditionally, exactly matching pre-Phase-2
  // behavior, never reading any such flag even if one were somehow present.
  it("always returns the full fact_context shape, never reading a compactFactContextEnabled flag even if one is attached to deps", async () => {
    const fake = fakeGetRef(async () => ({
      ref: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "chunk body",
      factContext: sampleFactContext,
      summary: null,
      conflictFlag: null,
    }));
    const depsWithStrayFlag = { getRef: fake, compactFactContextEnabled: true } as unknown as { getRef: GetRefQueryPort };

    const result = await handleFetchTool({ ref: "chunk:c1" }, identity, depsWithStrayFlag);

    expect(result).toMatchObject({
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
    });
  });
});
