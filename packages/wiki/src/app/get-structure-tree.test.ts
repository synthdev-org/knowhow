import { describe, expect, it } from "vitest";

import { createFakeStructureStore, seedPage } from "./fakes.js";
import { GetStructureTree } from "./get-structure-tree.js";
import type { QueryContext } from "./ports.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "tenant-a",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
  includeExpired: false,
};

describe("GetStructureTree", () => {
  it("builds the tree from wiki.page rows with no synthesis/search involved", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "pricing", title: "Pricing", kind: "cluster" });
    seedPage(store.state, "tenant-a", { id: "2", slug: "surge", title: "Surge", kind: "cluster", sidebarPath: "pricing" });
    const useCase = new GetStructureTree({ structureStore: store });

    const tree = await useCase.execute(QUERY_CONTEXT);

    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]!.slug).toBe("pricing");
    expect(tree.nodes[0]!.children[0]!.slug).toBe("surge");
  });

  it("only reads this tenant's pages", async () => {
    const store = createFakeStructureStore();
    seedPage(store.state, "tenant-a", { id: "1", slug: "a-page", title: "A", kind: "cluster" });
    seedPage(store.state, "tenant-b", { id: "2", slug: "b-page", title: "B", kind: "cluster" });
    const useCase = new GetStructureTree({ structureStore: store });

    const tree = await useCase.execute(QUERY_CONTEXT);

    expect(tree.nodes.map((n) => n.slug)).toEqual(["a-page"]);
  });
});
