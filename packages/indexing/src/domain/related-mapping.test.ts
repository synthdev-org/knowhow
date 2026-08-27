import { describe, expect, it } from "vitest";

import type { GraphNode } from "./dtos.js";
import { groupRelatedEntitiesForResult, mapGraphNodeToRelatedEdge } from "./related-mapping.js";

describe("mapGraphNodeToRelatedEdge", () => {
  it("maps entity/rel/depth straight through, defaulting weight to 1 and factContext to null", () => {
    const node: GraphNode = { entityId: "e2", type: "service", name: "billing-api", rel: "calls", depth: 3 };

    expect(mapGraphNodeToRelatedEdge(node)).toEqual({
      entity: { id: "e2", name: "billing-api", type: "service" },
      rel: "calls",
      weight: 1,
      pathDepth: 3,
      factContext: null,
    });
  });
});

describe("groupRelatedEntitiesForResult", () => {
  it("seeds every requested ref with an empty array before grouping any rows", () => {
    const result = groupRelatedEntitiesForResult([{ id: "c1" }, { id: "c2" }], []);
    expect(result).toEqual({ c1: [], c2: [] });
  });

  it("groups multiple rows for the same ref id into one array, preserving row order", () => {
    const result = groupRelatedEntitiesForResult(
      [{ id: "c1" }],
      [
        { refId: "c1", entity: { id: "e1", name: "Alice", type: "person" }, rel: "authored" },
        { refId: "c1", entity: { id: "e2", name: "billing-api", type: "service" }, rel: "mentions" },
      ],
    );

    expect(result).toEqual({
      c1: [
        { entity: { id: "e1", name: "Alice", type: "person" }, rel: "authored" },
        { entity: { id: "e2", name: "billing-api", type: "service" }, rel: "mentions" },
      ],
    });
  });

  it("keeps a ref with zero matches as an explicit empty array, distinct from a ref with matches", () => {
    const result = groupRelatedEntitiesForResult(
      [{ id: "c1" }, { id: "c2" }],
      [{ refId: "c1", entity: { id: "e1", name: "Alice", type: "person" }, rel: "authored" }],
    );

    expect(result).toEqual({
      c1: [{ entity: { id: "e1", name: "Alice", type: "person" }, rel: "authored" }],
      c2: [],
    });
  });
});
