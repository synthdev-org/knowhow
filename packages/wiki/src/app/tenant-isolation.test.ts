// Tenant-isolation as a CORRECTNESS UNIT CASE (rule-testing;
// docs/specs/spec-wiki.md Non-functional requirements: "Tenant isolation is
// a correctness property, not a performance one — test it as such"). The
// fake `StructureStore` deliberately HOLDS both tenants' data at once (see
// fakes.ts's header comment) so these tests prove wiki/app's use cases
// always thread the CALLER-SUPPLIED tenantID through correctly and never
// leak a cross-tenant read — even against a fake with no RLS to fall back
// on as a safety net (the real safety net, RLS, is a DIFFERENT layer's
// integration-test concern; this file is about the application code's own
// discipline).
import { describe, expect, it } from "vitest";

import { NOT_FOUND } from "@knowhow/search";

import { ApproveStructureChange } from "./approve-structure-change.js";
import { createFakeStructureStore, seedObservation, seedPage, seedTenantConfig } from "./fakes.js";
import { GetPage } from "./get-page.js";
import { GetStructureTree } from "./get-structure-tree.js";
import type { GetRelatedQueryPort, PageSynthesizer, QueryContext, SearchQueryPort } from "./ports.js";
import { ProposeStructureChange } from "./propose-structure-change.js";
import { ReconcileStructure } from "./reconcile-structure.js";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";

function queryContextFor(tenantId: string): QueryContext {
  return { tenantId, asOf: "2026-07-24T00:00:00Z", accessLevel: "internal", includeSuperseded: false, includeExpired: false };
}

function twoTenantStore() {
  const store = createFakeStructureStore();
  seedPage(store.state, TENANT_A, { id: "a1", slug: "shared-slug", title: "Tenant A's page", kind: "cluster" });
  seedPage(store.state, TENANT_B, { id: "b1", slug: "shared-slug", title: "Tenant B's page", kind: "cluster" });
  return store;
}

describe("Tenant isolation — GetStructureTree", () => {
  it("never returns tenant B's pages when called for tenant A, even though both share a slug", async () => {
    const store = twoTenantStore();
    const useCase = new GetStructureTree({ structureStore: store });

    const treeA = await useCase.execute(queryContextFor(TENANT_A));
    const treeB = await useCase.execute(queryContextFor(TENANT_B));

    expect(treeA.nodes).toHaveLength(1);
    expect(treeA.nodes[0]!.title).toBe("Tenant A's page");
    expect(treeB.nodes[0]!.title).toBe("Tenant B's page");
  });
});

describe("Tenant isolation — GetPage", () => {
  it("resolves the SAME slug to each tenant's own distinct page, never the other tenant's", async () => {
    const store = twoTenantStore();
    const search: SearchQueryPort = {
      execute: async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "x",
            score: 1,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        nextCursor: undefined,
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }),
    };
    const getRelated: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    const pageSynthesizer: PageSynthesizer = { synthesizePage: async () => "body" };
    const getPage = new GetPage({ structureStore: store, search, getRelated, pageSynthesizer });

    const pageA = await getPage.execute({ slug: "shared-slug" }, queryContextFor(TENANT_A));
    const pageB = await getPage.execute({ slug: "shared-slug" }, queryContextFor(TENANT_B));

    expect(pageA.title).toBe("Tenant A's page");
    expect(pageB.title).toBe("Tenant B's page");
    expect(pageA.ref).not.toBe(pageB.ref);
  });
});

describe("Tenant isolation — structure-change proposals", () => {
  it("a proposal created for tenant A never appears in tenant B's pending list", async () => {
    const store = createFakeStructureStore();
    const propose = new ProposeStructureChange({ structureStore: store });
    await propose.execute(TENANT_A, {
      entries: [
        {
          page: { slug: "p", title: "P", kind: "entity", memberEntityIds: ["e1"], sidebarPath: "", status: "published", origin: "reconciled" },
          reason: "added",
          signals: {},
        },
      ],
    });

    const pendingForB = await store.listPendingProposals(TENANT_B);
    const pendingForA = await store.listPendingProposals(TENANT_A);

    expect(pendingForB).toHaveLength(0);
    expect(pendingForA).toHaveLength(1);
  });

  it("ApproveStructureChange for tenant A cannot approve a proposal that only exists for tenant B", async () => {
    const store = createFakeStructureStore();
    const proposalForB = await new ProposeStructureChange({ structureStore: store }).execute(TENANT_B, {
      entries: [
        {
          page: { slug: "p", title: "P", kind: "entity", memberEntityIds: ["e1"], sidebarPath: "", status: "published", origin: "reconciled" },
          reason: "added",
          signals: {},
        },
      ],
    });
    const approve = new ApproveStructureChange({ structureStore: store });

    await expect(approve.execute(TENANT_A, proposalForB.id, "reviewer")).rejects.toThrow(/no structure_change_proposal/);
  });
});

describe("Tenant isolation — ReconcileStructure", () => {
  it("computes tenant A's diff only from tenant A's own observation history, never tenant B's", async () => {
    const store = createFakeStructureStore();
    // Tenant B has rich, persistent observation history that WOULD produce a
    // proposal if it leaked into tenant A's computation.
    seedObservation(store.state, TENANT_B, {
      rerunRef: "r1",
      groupings: [{ candidateId: "community:b", memberEntityIds: ["b1", "b2", "b3"] }],
      signature: { nodes: [] },
    });
    const useCase = new ReconcileStructure({ structureStore: store, config: { window: 1, minPersistence: 0, jaccardMin: 0.5 } });

    const resultForA = await useCase.execute(TENANT_A);

    expect(resultForA).toBeNull(); // tenant A has NO observation history of its own
  });
});

describe("Tenant isolation — wiki.tenant_config", () => {
  it("each tenant's config is independent even when both are seeded", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT_A, { accessLevel: "internal" });
    seedTenantConfig(store.state, TENANT_B, { accessLevel: "restricted" });

    const configA = await store.getTenantConfig(TENANT_A);
    const configB = await store.getTenantConfig(TENANT_B);

    expect(configA!.accessLevel).toBe("internal");
    expect(configB!.accessLevel).toBe("restricted");
  });
});
