import { describe, expect, it } from "vitest";

import type { StructureDiff } from "../domain/dtos.js";
import { createFakeStructureStore } from "./fakes.js";
import { ProposeStructureChange } from "./propose-structure-change.js";

const DIFF: StructureDiff = {
  entries: [
    {
      page: { slug: "manual-page", title: "Manual Page", kind: "entity", memberEntityIds: ["e1"], sidebarPath: "", status: "published", origin: "manual" },
      reason: "added",
      signals: {},
    },
  ],
};

describe("ProposeStructureChange — on-demand trigger, FR11", () => {
  it("writes an ordinary pending proposal through the same gate ReconcileStructure uses", async () => {
    const store = createFakeStructureStore();
    const useCase = new ProposeStructureChange({ structureStore: store });

    const proposal = await useCase.execute("tenant-a", DIFF);

    expect(proposal.status).toBe("pending");
    expect(proposal.diff).toEqual(DIFF);
    expect(store.state.proposals).toHaveLength(1);
  });
});
