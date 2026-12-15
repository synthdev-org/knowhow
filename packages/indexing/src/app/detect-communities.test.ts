// Unit tests for DetectCommunities' ORCHESTRATION logic (plan-phase-5.md
// "Layer 4 — GraphRAG" / "The community-detection batch job"): the tenant-
// filtering seam, the level-0-vs-level-1+ memberSummaries assembly, the
// max-member-sensitivity computation, and per-community degrade-on-failure.
// The real Louvain math is NOT exercised here (see
// domain/clustering/louvain-community-detection.test.ts for that) — only a
// faked `GraphStore`/`CommunityStore`/`Enricher`/`Embedder` (rule-testing
// rule 4 — fakes at ports). Driven SYNCHRONOUSLY — `execute()` is awaited
// directly, no timers/scheduler involved (rule-testing rule 6).

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { describe, expect, it, vi } from "vitest";

import type { CommunityStore, CommunityWrite, EntityDescriptor } from "../domain/community-store.js";
import type { CommunityAssignment, Sensitivity } from "../domain/dtos.js";
import type { GraphStore } from "../domain/ports.js";
import { DetectCommunities, type DetectCommunitiesDeps } from "./detect-communities.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT_ID = "22222222-2222-2222-2222-222222222222";

function assignment(communityId: string, level: number, entityIds: string[]): CommunityAssignment {
  return { communityId, level, entityIds };
}

function fakeGraphStore(detectCommunities: GraphStore["detectCommunities"]): GraphStore {
  return {
    upsertEntities: vi.fn(),
    detectCommunities: vi.fn(detectCommunities),
    traverse: vi.fn(),
  } as unknown as GraphStore;
}

function fakeEnricher(summarizeCommunity: Enricher["summarizeCommunity"]): Enricher {
  return {
    enrichChunk: vi.fn(),
    extractPropositions: vi.fn(),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(),
    summarizeCommunity: vi.fn(summarizeCommunity),
  } as unknown as Enricher;
}

function fakeEmbedder(): Embedder {
  return { embed: vi.fn(async () => [0.5, 0.5]), dimensions: 2, model: "fake-embedder" };
}

/** Every field defaults to a `vi.fn()` so callers can hold onto whichever
 * mock they need to assert on directly, without a cast. Every entity, by
 * default, resolves to TENANT_ID. */
function fakeCommunityStore(overrides: Partial<CommunityStore> = {}): CommunityStore {
  return {
    resolveEntityTenant: overrides.resolveEntityTenant ?? vi.fn(async () => TENANT_ID),
    loadEntities:
      overrides.loadEntities ??
      vi.fn(async (_tenantID: string, entityIds: readonly string[]) =>
        entityIds.map((id): EntityDescriptor => ({ id, type: "concept", name: `entity-${id}` })),
      ),
    loadLinkSensitivities: overrides.loadLinkSensitivities ?? vi.fn(async () => [] as Sensitivity[]),
    saveCommunity: overrides.saveCommunity ?? vi.fn(async () => "new-community-id"),
    clearCommunities: overrides.clearCommunities ?? vi.fn(async () => undefined),
    loadPolicyExcludedEntityIds: overrides.loadPolicyExcludedEntityIds ?? vi.fn(async () => [] as string[]),
  };
}

function makeDeps(overrides: Partial<DetectCommunitiesDeps> = {}): DetectCommunitiesDeps {
  return {
    graphStore: overrides.graphStore ?? fakeGraphStore(async () => []),
    communityStore: overrides.communityStore ?? fakeCommunityStore(),
    enricher: overrides.enricher ?? fakeEnricher(async () => "a community summary"),
    embedder: overrides.embedder ?? fakeEmbedder(),
    onCommunityFailure: overrides.onCommunityFailure,
    onExcludedByPolicy: overrides.onExcludedByPolicy,
  };
}

describe("DetectCommunities.execute — empty graph", () => {
  it("returns an empty result and never calls communityStore/enricher/embedder when there are no communities", async () => {
    const communityStore = fakeCommunityStore();
    const detect = new DetectCommunities(makeDeps({ communityStore }));

    const result = await detect.execute(TENANT_ID);

    expect(result).toEqual({ levelsBuilt: [], communitiesCreated: 0 });
    expect(communityStore.resolveEntityTenant).not.toHaveBeenCalled();
    expect(communityStore.saveCommunity).not.toHaveBeenCalled();
  });

  it("still clears the tenant's prior-run communities even when this run persists nothing", async () => {
    const communityStore = fakeCommunityStore();
    const detect = new DetectCommunities(makeDeps({ communityStore }));

    await detect.execute(TENANT_ID);

    expect(communityStore.clearCommunities).toHaveBeenCalledWith(TENANT_ID);
  });
});

describe("DetectCommunities.execute — re-run safety (plan-compliance fix)", () => {
  it("clears the tenant's prior-run communities BEFORE persisting this run's, so a repeated run converges instead of accumulating", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"])]);
    const calls: string[] = [];
    const clearCommunities = vi.fn(async () => {
      calls.push("clear");
    });
    const saveCommunity = vi.fn(async () => {
      calls.push("save");
      return "id";
    });
    const communityStore = fakeCommunityStore({ clearCommunities, saveCommunity });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    await detect.execute(TENANT_ID);

    expect(calls).toEqual(["clear", "save"]);
    expect(clearCommunities).toHaveBeenCalledWith(TENANT_ID);
  });
});

describe("DetectCommunities.execute — tenant filtering", () => {
  it("only processes communities that resolve to the requested tenant", async () => {
    const graphStore = fakeGraphStore(async () => [
      assignment("c-mine", 0, ["e1"]),
      assignment("c-other", 0, ["e2"]),
    ]);
    const resolveEntityTenant = vi.fn(async (entityId: string) => (entityId === "e1" ? TENANT_ID : OTHER_TENANT_ID));
    const saveCommunity = vi.fn(async () => "id");
    const communityStore = fakeCommunityStore({ resolveEntityTenant, saveCommunity });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    const result = await detect.execute(TENANT_ID);

    expect(result.communitiesCreated).toBe(1);
    expect(saveCommunity).toHaveBeenCalledTimes(1);
    expect(saveCommunity).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ communityId: "c-mine" }));
  });

  it("resolves each distinct entity id's tenant only once, even across multiple assignments", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1", "e2"]), assignment("c2", 0, ["e1"])]);
    const resolveEntityTenant = vi.fn(async () => TENANT_ID);
    const communityStore = fakeCommunityStore({ resolveEntityTenant });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    await detect.execute(TENANT_ID);

    // Both assignments' representative entity id is "e1" (entityIds[0]) —
    // resolved once, reused for the second assignment.
    expect(resolveEntityTenant).toHaveBeenCalledTimes(1);
    expect(resolveEntityTenant).toHaveBeenCalledWith("e1");
  });

  it("skips an assignment with an empty entityIds list without resolving any tenant for it", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("empty", 0, [])]);
    const resolveEntityTenant = vi.fn(async () => TENANT_ID);
    const communityStore = fakeCommunityStore({ resolveEntityTenant });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    const result = await detect.execute(TENANT_ID);

    expect(resolveEntityTenant).not.toHaveBeenCalled();
    expect(result).toEqual({ levelsBuilt: [], communitiesCreated: 0 });
  });
});

describe("DetectCommunities.execute — level 0 member summaries", () => {
  it("summarizes level 0 from the member entities' own descriptive text", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1", "e2"])]);
    const loadEntities = vi.fn(async () => [
      { id: "e1", type: "service", name: "billing-api" },
      { id: "e2", type: "person", name: "Ada" },
    ]);
    const communityStore = fakeCommunityStore({ loadEntities });
    const summarizeCommunity = vi.fn(async () => "synthesized level-0 summary");
    const enricher = fakeEnricher(summarizeCommunity);

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore, enricher }));
    await detect.execute(TENANT_ID);

    expect(summarizeCommunity).toHaveBeenCalledWith(["billing-api (service)", "Ada (person)"], TENANT_ID);
  });
});

describe("DetectCommunities.execute — recursion across levels", () => {
  it("summarizes a level-1 community from the level-0 summaries of its child communities, not raw entities", async () => {
    const graphStore = fakeGraphStore(async () => [
      assignment("child-a", 0, ["e1"]),
      assignment("child-b", 0, ["e2"]),
      assignment("parent", 1, ["e1", "e2"]),
    ]);
    const summarizeCommunity = vi
      .fn()
      .mockResolvedValueOnce("summary of child a")
      .mockResolvedValueOnce("summary of child b")
      .mockResolvedValueOnce("summary of parent");
    const enricher = fakeEnricher(summarizeCommunity);

    const detect = new DetectCommunities(makeDeps({ graphStore, enricher }));
    const result = await detect.execute(TENANT_ID);

    expect(result.levelsBuilt).toEqual([0, 1]);
    expect(result.communitiesCreated).toBe(3);
    // The level-1 call's memberSummaries are the two level-0 summaries, not
    // entity descriptions.
    expect(summarizeCommunity).toHaveBeenNthCalledWith(3, ["summary of child a", "summary of child b"], TENANT_ID);
  });

  it("skips a level-1 community whose child summaries never persisted, without calling summarizeCommunity for it", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("parent-with-no-children", 1, ["e9"])]);
    const summarizeCommunity = vi.fn(async () => "should not be called");
    const enricher = fakeEnricher(summarizeCommunity);
    const onCommunityFailure = vi.fn();

    const detect = new DetectCommunities(makeDeps({ graphStore, enricher, onCommunityFailure }));
    const result = await detect.execute(TENANT_ID);

    expect(summarizeCommunity).not.toHaveBeenCalled();
    expect(result).toEqual({ levelsBuilt: [], communitiesCreated: 0 });
    // Exact message, not just "some Error" — distinguishes the clean
    // "nothing to synthesize" skip from any other failure that might
    // reach this same catch block with a different message (e.g. a
    // malformed prior-level record blowing up member-summary resolution).
    expect(onCommunityFailure).toHaveBeenCalledWith(
      1,
      "parent-with-no-children",
      expect.objectContaining({ message: "no member summaries to synthesize" }),
    );
  });
});

describe("DetectCommunities.execute — max-member-sensitivity", () => {
  it("records the most restrictive sensitivity among the community's linked fact_context rows", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1", "e2"])]);
    const loadLinkSensitivities = vi.fn(async () => ["public", "confidential"] as Sensitivity[]);
    const saveCommunity = vi.fn(async () => "id");
    const communityStore = fakeCommunityStore({ loadLinkSensitivities, saveCommunity });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    await detect.execute(TENANT_ID);

    expect(saveCommunity).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ sensitivity: "confidential" }));
  });

  it("falls back to the most restrictive default when the community has no associated links", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"])]);
    const loadLinkSensitivities = vi.fn(async () => [] as Sensitivity[]);
    const saveCommunity = vi.fn(async () => "id");
    const communityStore = fakeCommunityStore({ loadLinkSensitivities, saveCommunity });

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore }));
    await detect.execute(TENANT_ID);

    expect(saveCommunity).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ sensitivity: "confidential" }));
  });
});

describe("DetectCommunities.execute — persisted write shape", () => {
  it("saves the community with level, communityId, entityIds, null title, embedding, and embeddingModel", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("louvain-3", 0, ["e1"])]);
    const embedder: Embedder = { embed: vi.fn(async () => [1, 2, 3]), dimensions: 3, model: "test-embedder-v2" };
    const saveCommunity = vi.fn(async () => "id");
    const communityStore = fakeCommunityStore({ saveCommunity });
    const enricher = fakeEnricher(async () => "content");

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore, embedder, enricher }));
    await detect.execute(TENANT_ID);

    expect(saveCommunity).toHaveBeenCalledWith(TENANT_ID, {
      level: 0,
      communityId: "louvain-3",
      title: null,
      content: "content",
      entityIds: ["e1"],
      sensitivity: "confidential",
      embedding: [1, 2, 3],
      embeddingModel: "test-embedder-v2",
    } satisfies CommunityWrite);
  });
});

describe("DetectCommunities.execute — per-community degrade on failure", () => {
  it("skips a community whose summarizeCommunity call fails, without aborting the rest of the level", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"]), assignment("c2", 0, ["e2"])]);
    const summarizeCommunity = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider unreachable"))
      .mockResolvedValueOnce("second community summary");
    const enricher = fakeEnricher(summarizeCommunity);
    const onCommunityFailure = vi.fn();

    const detect = new DetectCommunities(makeDeps({ graphStore, enricher, onCommunityFailure }));
    const result = await detect.execute(TENANT_ID);

    expect(result.communitiesCreated).toBe(1);
    expect(onCommunityFailure).toHaveBeenCalledTimes(1);
    expect(onCommunityFailure).toHaveBeenCalledWith(0, "c1", expect.any(Error));
  });

  it("skips a community whose saveCommunity call fails, without aborting the run", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"]), assignment("c2", 0, ["e2"])]);
    const saveCommunity = vi.fn().mockRejectedValueOnce(new Error("db unreachable")).mockResolvedValueOnce("id");
    const communityStore = fakeCommunityStore({ saveCommunity });
    const onCommunityFailure = vi.fn();

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore, onCommunityFailure }));
    const result = await detect.execute(TENANT_ID);

    expect(result.communitiesCreated).toBe(1);
    expect(onCommunityFailure).toHaveBeenCalledTimes(1);
  });

  it("still returns normally (no throw) even when onCommunityFailure is left at its default", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"])]);
    const enricher = fakeEnricher(async () => {
      throw new Error("boom");
    });

    const detect = new DetectCommunities(makeDeps({ graphStore, enricher }));

    await expect(detect.execute(TENANT_ID)).resolves.toEqual({ levelsBuilt: [], communitiesCreated: 0 });
  });
});

describe("DetectCommunities.execute — default failure handler", () => {
  it("logs the level, communityId, and a retry-next-run message via console.warn when onCommunityFailure is left at its default", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"])]);
    const enricher = fakeEnricher(async () => {
      throw new Error("boom");
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const detect = new DetectCommunities(makeDeps({ graphStore, enricher }));
      await detect.execute(TENANT_ID);

      expect(warnSpy).toHaveBeenCalledWith(
        'indexing/: DetectCommunities skipped level-0 community "c1" after a failure — will retry next run',
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("DetectCommunities.execute — level ordering and per-level scoping", () => {
  it("processes levels in ascending order regardless of the order assignments arrive in, and loads entities only for level 0", async () => {
    const graphStore = fakeGraphStore(async () => [
      // Deliberately out of ascending order: level 2 first, level 0 split
      // across two entries, level 1 last.
      assignment("top", 2, ["e1", "e2"]),
      assignment("child-a", 0, ["e1"]),
      assignment("mid", 1, ["e1", "e2"]),
      assignment("child-b", 0, ["e2"]),
    ]);
    const loadEntities = vi.fn(async (_tenantID: string, entityIds: readonly string[]) =>
      entityIds.map((id): EntityDescriptor => ({ id, type: "concept", name: `entity-${id}` })),
    );
    const communityStore = fakeCommunityStore({ loadEntities });
    const onCommunityFailure = vi.fn();

    const detect = new DetectCommunities(makeDeps({ graphStore, communityStore, onCommunityFailure }));
    const result = await detect.execute(TENANT_ID);

    // Only correct if levels are sorted ascending (0 -> 1 -> 2) before
    // processing — "mid" needs level 0's records already persisted, and
    // "top" needs level 1's, so any input order other than ascending
    // breaks the chain and undercounts. All four assignments here form a
    // consistent chain and must all persist.
    expect(result).toEqual({ levelsBuilt: [0, 1, 2], communitiesCreated: 4 });
    // A clean, fully-resolvable chain never invokes the degrade path.
    expect(onCommunityFailure).not.toHaveBeenCalled();
    // memberSummaries for level 1+ come from priorLevelRecords, never
    // entitiesById (see community-assembly.ts) — loadEntities is called
    // exactly once, for level 0's union of entity ids.
    expect(loadEntities).toHaveBeenCalledTimes(1);
  });
});

describe("DetectCommunities.execute — never calls ChatModel directly", () => {
  it("its only LLM-shaped dependency is Enricher.summarizeCommunity", () => {
    const deps = makeDeps();
    // Structural assertion: DetectCommunitiesDeps carries an `Enricher`
    // instance, never a lower-level ChatModel — the sole-ChatModel-caller
    // guarantee (spec-llm-observability.md) is enforced by this use case's
    // own dependency shape, not by a runtime check.
    expect(typeof deps.enricher.summarizeCommunity).toBe("function");
    expect((deps as unknown as Record<string, unknown>)["chatModel"]).toBeUndefined();
  });
});

describe("DetectCommunities.execute — container indexing policy exclusion (Phase 3)", () => {
  it("removes policy-flagged entities before summarisation so their names never reach the enricher", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["safe", "flagged"])]);
    const communityStore = fakeCommunityStore({ loadPolicyExcludedEntityIds: vi.fn(async () => ["flagged"]) });
    const enricher = fakeEnricher(async () => "summary");
    const onExcludedByPolicy = vi.fn();

    await new DetectCommunities(makeDeps({ graphStore, communityStore, enricher, onExcludedByPolicy })).execute(TENANT_ID);

    const prompts = vi.mocked(enricher.summarizeCommunity).mock.calls.flatMap(([members]) => members);
    expect(prompts).toEqual(["entity-safe (concept)"]);
    expect(communityStore.saveCommunity).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ entityIds: ["safe"] }),
    );
    expect(onExcludedByPolicy).toHaveBeenCalledWith({ tenantID: TENANT_ID, entities: 1 });
  });

  it("skips an assignment whose entities are all flagged, calling neither enricher nor embedder", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["flagged"])]);
    const communityStore = fakeCommunityStore({ loadPolicyExcludedEntityIds: vi.fn(async () => ["flagged"]) });
    const enricher = fakeEnricher(async () => "summary");
    const embedder = fakeEmbedder();

    const result = await new DetectCommunities(makeDeps({ graphStore, communityStore, enricher, embedder })).execute(
      TENANT_ID,
    );

    expect(result).toEqual({ levelsBuilt: [], communitiesCreated: 0 });
    expect(enricher.summarizeCommunity).not.toHaveBeenCalled();
    expect(embedder.embed).not.toHaveBeenCalled();
  });

  it("keeps higher levels consistent: a level-1 summary is built only from filtered level-0 members", async () => {
    const graphStore = fakeGraphStore(async () => [
      assignment("c0", 0, ["a", "flagged"]),
      assignment("c1", 1, ["a", "flagged"]),
    ]);
    const communityStore = fakeCommunityStore({ loadPolicyExcludedEntityIds: vi.fn(async () => ["flagged"]) });
    const enricher = fakeEnricher(async (members) => `summary of ${members.join("|")}`);

    const result = await new DetectCommunities(makeDeps({ graphStore, communityStore, enricher })).execute(TENANT_ID);

    expect(result.communitiesCreated).toBe(2);
    const allInputs = vi.mocked(enricher.summarizeCommunity).mock.calls.flatMap(([members]) => members);
    expect(allInputs.some((text) => text.includes("flagged"))).toBe(false);
  });

  it("fails closed: if the exclusion set cannot be loaded the run aborts before any summarisation", async () => {
    const graphStore = fakeGraphStore(async () => [assignment("c1", 0, ["e1"])]);
    const communityStore = fakeCommunityStore({
      loadPolicyExcludedEntityIds: vi.fn(async () => {
        throw new Error("db down");
      }),
    });
    const enricher = fakeEnricher(async () => "summary");

    await expect(new DetectCommunities(makeDeps({ graphStore, communityStore, enricher })).execute(TENANT_ID)).rejects.toThrow(
      "db down",
    );
    expect(enricher.summarizeCommunity).not.toHaveBeenCalled();
  });
});
