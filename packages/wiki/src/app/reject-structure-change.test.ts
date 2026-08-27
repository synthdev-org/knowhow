import { describe, expect, it } from "vitest";

import type { StructureDiff } from "../domain/dtos.js";
import { createFakeStructureStore } from "./fakes.js";
import { ProposeStructureChange } from "./propose-structure-change.js";
import { RejectStructureChange } from "./reject-structure-change.js";

const TENANT = "tenant-a";
const DIFF: StructureDiff = {
  entries: [
    {
      page: { slug: "p", title: "P", kind: "entity", memberEntityIds: ["e1"], sidebarPath: "", status: "published", origin: "reconciled" },
      reason: "added",
      signals: {},
    },
  ],
};

describe("RejectStructureChange", () => {
  it("marks the proposal rejected and applies nothing to wiki.page/wiki.redirect", async () => {
    const store = createFakeStructureStore();
    const proposal = await new ProposeStructureChange({ structureStore: store }).execute(TENANT, DIFF);
    const reject = new RejectStructureChange({ structureStore: store });

    const result = await reject.execute(TENANT, proposal.id, "maintainer@example.com");

    expect(result.status).toBe("rejected");
    expect(result.reviewedBy).toBe("maintainer@example.com");
    expect(store.state.pages).toHaveLength(0);
    expect(store.state.redirects).toHaveLength(0);
  });

  it("throws when the proposal doesn't exist", async () => {
    const store = createFakeStructureStore();
    const reject = new RejectStructureChange({ structureStore: store });

    await expect(reject.execute(TENANT, "nope", "reviewer")).rejects.toThrow(/no structure_change_proposal/);
  });

  it("throws when the proposal isn't pending", async () => {
    const store = createFakeStructureStore();
    const proposal = await new ProposeStructureChange({ structureStore: store }).execute(TENANT, DIFF);
    const reject = new RejectStructureChange({ structureStore: store });
    await reject.execute(TENANT, proposal.id, "first");

    await expect(reject.execute(TENANT, proposal.id, "second")).rejects.toThrow(/not "pending"/);
  });
});
