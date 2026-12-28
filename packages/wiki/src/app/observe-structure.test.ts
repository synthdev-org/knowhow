import { describe, expect, it, vi } from "vitest";

import { createFakeStructureStore, seedTenantConfig } from "./fakes.js";
import { OBSERVE_STRUCTURE_MAX_PAGES, OBSERVE_STRUCTURE_PAGE_SIZE, ObserveStructure } from "./observe-structure.js";
import type { CommunitySummaryItem, EntitySummaryItem, QueryContext, SummaryArtifactSummaryItem } from "./ports.js";

type PagedListPort<T> = {
  execute: (
    queryContext: QueryContext,
    listOpts: { limit: number; cursor?: string; updatedSince?: string },
  ) => Promise<{ items: T[]; nextCursor?: string }>;
};

function singlePageList<T>(items: T[]): PagedListPort<T> {
  return { execute: vi.fn(async () => ({ items, nextCursor: undefined })) };
}

const ENTITY: EntitySummaryItem = { id: "e1", name: "Pricing Engine", type: "service" };
const COMMUNITY: CommunitySummaryItem = { id: "c1", level: 0, title: "Pricing subsystem", content: "...", entityIDs: ["e1"] };
const SUMMARY: SummaryArtifactSummaryItem = { id: "s1", level: 0, content: "A RAPTOR summary about pricing.", chunkIDs: ["chunk-1"] };

function deps(overrides: { entities?: EntitySummaryItem[]; communities?: CommunitySummaryItem[]; summaries?: SummaryArtifactSummaryItem[] } = {}) {
  const structureStore = createFakeStructureStore();
  seedTenantConfig(structureStore.state, "tenant-a", { accessLevel: "internal" });
  return {
    structureStore,
    listEntities: singlePageList(overrides.entities ?? [ENTITY]),
    listCommunities: singlePageList(overrides.communities ?? [COMMUNITY]),
    listSummaries: singlePageList(overrides.summaries ?? [SUMMARY]),
  };
}

describe("ObserveStructure", () => {
  it("lists with a viewer-less QueryContext (org rows only) and reports one admin read", async () => {
    const d = deps();
    const onVisibilityRead = vi.fn();

    await new ObserveStructure({ ...d, onVisibilityRead }).execute("tenant-a", "rerun-1");

    const ctx = vi.mocked(d.listEntities.execute).mock.calls[0]![0];
    expect("viewer" in ctx).toBe(false);
    expect(onVisibilityRead).toHaveBeenCalledExactlyOnceWith("admin");
  });

  it("writes exactly one wiki.structure_observation row per rerun", async () => {
    const d = deps();
    const useCase = new ObserveStructure(d);

    await useCase.execute("tenant-a", "rerun-1");

    expect(d.structureStore.writeObservation).toHaveBeenCalledTimes(1);
    expect(d.structureStore.state.observations).toHaveLength(1);
    expect(d.structureStore.state.observations[0]!.rerunRef).toBe("rerun-1");
  });

  it("derives candidate groupings from communities (entity ids), summaries (chunk ids), and singleton entities", async () => {
    const d = deps();
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    expect(record.groupings).toEqual(
      expect.arrayContaining([
        { candidateId: "community:c1", memberEntityIds: ["e1"] },
        { candidateId: "summary:s1", memberEntityIds: ["chunk-1"] },
        { candidateId: "entity:e1", memberEntityIds: ["e1"] },
      ]),
    );
  });

  it("nests a community's member entities under it in the signature, and lists orphan entities/summaries at the top level", async () => {
    const orphan: EntitySummaryItem = { id: "e2", name: "Orphan Entity", type: "concept" };
    const d = deps({ entities: [ENTITY, orphan] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const communityNode = record.signature.nodes.find((n) => n.slug === "community:c1");
    expect(communityNode?.children.map((c) => c.slug)).toEqual(["entity:e1"]);
    expect(communityNode?.kind).toBe("cluster");
    const orphanNode = record.signature.nodes.find((n) => n.slug === "entity:e2");
    expect(orphanNode).toEqual({ slug: "entity:e2", title: "Orphan Entity", kind: "entity", children: [] });
    expect(record.signature.nodes.map((n) => n.slug)).toEqual(
      expect.arrayContaining(["community:c1", "entity:e2", "summary:s1"]),
    );
    expect(record.signature.nodes.map((n) => n.slug)).not.toContain("entity:e1"); // covered by the community, not an orphan
  });

  it("omits a community member's node from its children when that entity id is not in the current entity enumeration", async () => {
    const d = deps({ communities: [{ ...COMMUNITY, entityIDs: ["e1", "missing-entity"] }] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const communityNode = record.signature.nodes.find((n) => n.slug === "community:c1");
    expect(communityNode?.children).toEqual([{ slug: "entity:e1", title: "Pricing Engine", kind: "entity", children: [] }]);
  });

  it("falls back to a generated 'Untitled community (<id>)' title when a community has no title", async () => {
    const d = deps({ communities: [{ ...COMMUNITY, title: null }] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const communityNode = record.signature.nodes.find((n) => n.slug === "community:c1");
    expect(communityNode?.title).toBe("Untitled community (c1)");
  });

  it("titles a summary node 'Summary <id>' when its content is empty", async () => {
    const d = deps({ summaries: [{ id: "s-empty", level: 0, content: "", chunkIDs: [] }] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const node = record.signature.nodes.find((n) => n.slug === "summary:s-empty");
    expect(node).toEqual({ slug: "summary:s-empty", title: "Summary s-empty", kind: "cluster", children: [] });
  });

  it("titles a summary node with its full content, un-truncated, at exactly 60 characters", async () => {
    const content = "x".repeat(60);
    const d = deps({ summaries: [{ id: "s-60", level: 0, content, chunkIDs: [] }] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const node = record.signature.nodes.find((n) => n.slug === "summary:s-60");
    expect(node?.title).toBe(content);
  });

  it("truncates a summary node's title to the first 60 characters plus an ellipsis when content exceeds 60 characters", async () => {
    const content = "y".repeat(61);
    const d = deps({ summaries: [{ id: "s-61", level: 0, content, chunkIDs: [] }] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    const node = record.signature.nodes.find((n) => n.slug === "summary:s-61");
    expect(node?.title).toBe(`${"y".repeat(60)}…`);
  });

  it("produces no groupings and no signature nodes when there are no entities, communities, or summaries", async () => {
    const d = deps({ entities: [], communities: [], summaries: [] });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    expect(record.groupings).toEqual([]);
    expect(record.signature.nodes).toEqual([]);
  });

  it("is idempotent per rerunRef: re-observing the same rerun overwrites, never duplicates", async () => {
    const d = deps();
    const useCase = new ObserveStructure(d);

    await useCase.execute("tenant-a", "rerun-1");
    await useCase.execute("tenant-a", "rerun-1");

    expect(d.structureStore.state.observations).toHaveLength(1);
    expect(d.structureStore.writeObservation).toHaveBeenCalledTimes(2);
  });

  it("a different rerunRef produces a second, distinct row", async () => {
    const d = deps();
    const useCase = new ObserveStructure(d);

    await useCase.execute("tenant-a", "rerun-1");
    await useCase.execute("tenant-a", "rerun-2");

    expect(d.structureStore.state.observations).toHaveLength(2);
  });

  it("throws TenantConfigNotFoundError when the tenant has no wiki.tenant_config row", async () => {
    const structureStore = createFakeStructureStore(); // no seedTenantConfig
    const useCase = new ObserveStructure({
      structureStore,
      listEntities: singlePageList([]),
      listCommunities: singlePageList([]),
      listSummaries: singlePageList([]),
    });

    await expect(useCase.execute("tenant-a", "rerun-1")).rejects.toThrow(/no wiki.tenant_config row/);
  });

  it("pages through Inventory results across multiple pages", async () => {
    const d = deps();
    const secondEntity: EntitySummaryItem = { id: "e2", name: "Second", type: "service" };
    let call = 0;
    d.listEntities.execute = vi.fn(async () => {
      call++;
      return call === 1 ? { items: [ENTITY], nextCursor: "page-2" } : { items: [secondEntity], nextCursor: undefined };
    });
    const useCase = new ObserveStructure(d);

    const record = await useCase.execute("tenant-a", "rerun-1");

    expect(d.listEntities.execute).toHaveBeenCalledTimes(2);
    expect(record.groupings.map((g) => g.candidateId)).toEqual(expect.arrayContaining(["entity:e1", "entity:e2"]));
  });

  it("calls each Inventory list port with the tenant, access level, and observation-safe query flags, plus the exact page size and cursor", async () => {
    const d = deps();
    const useCase = new ObserveStructure(d);

    await useCase.execute("tenant-a", "rerun-1");

    expect(d.listEntities.execute).toHaveBeenCalledWith(
      {
        tenantId: "tenant-a",
        accessLevel: "internal",
        asOf: expect.any(String),
        includeSuperseded: false,
        includeExpired: false,
      },
      { limit: OBSERVE_STRUCTURE_PAGE_SIZE, cursor: undefined },
    );
  });

  it("uses a caller-supplied pageSize instead of the default when one is configured", async () => {
    const d = deps();
    const useCase = new ObserveStructure({ ...d, pageSize: 50 });

    await useCase.execute("tenant-a", "rerun-1");

    expect(d.listEntities.execute).toHaveBeenCalledWith(expect.anything(), { limit: 50, cursor: undefined });
  });

  it("stops paging at exactly OBSERVE_STRUCTURE_MAX_PAGES even if the port keeps returning a nextCursor", async () => {
    const d = deps();
    let calls = 0;
    d.listEntities.execute = vi.fn(async () => {
      calls++;
      // Safety valve so a buggy off-by-one/decrement mutant can't hang this
      // test forever: force termination well past the real cap.
      return calls <= OBSERVE_STRUCTURE_MAX_PAGES + 5
        ? { items: [], nextCursor: `page-${calls}` }
        : { items: [], nextCursor: undefined };
    });
    const useCase = new ObserveStructure(d);

    await useCase.execute("tenant-a", "rerun-1");

    expect(calls).toBe(OBSERVE_STRUCTURE_MAX_PAGES);
  });
});
