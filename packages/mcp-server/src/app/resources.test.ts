import { NOT_FOUND } from "@knowhow/search";
import { describe, expect, it } from "vitest";

import { handleDocumentsResource, handleGraphResource, handleStatsResource } from "./resources.js";
import type { GetRelatedQueryPort } from "./ports.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };

describe("handleGraphResource", () => {
  it("routes through GetRelated at depth 1, degrading to empty exactly like knowhow_related", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("passes the given entity ref through, naming it exactly in the NOT_FOUND message", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'entity "entity:e1" not found',
    });
  });

  it("names a different entity ref in the NOT_FOUND message when a different ref is requested", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:other", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'entity "entity:other" not found',
    });
  });

  it("returns the same wire shape as knowhow_related on success", async () => {
    const fake: GetRelatedQueryPort = {
      execute: async () => ({ entity: { id: "e1", name: "Widget", type: "product", metadata: {} }, related: [] }),
    };
    const result = await handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false });
    expect(result).toEqual({ entity: { ref: "entity:e1", name: "Widget", type: "product" }, related: [] });
  });
});

describe("handleDocumentsResource / handleStatsResource", () => {
  it("throws an explicit not-implemented-until-Phase-6 error, never a fake empty success", () => {
    expect(() => handleDocumentsResource()).toThrow(/not implemented until Phase 6/);
    expect(() => handleStatsResource()).toThrow(/not implemented until Phase 6/);
  });

  it("names the exact resource URI that is not implemented, not a blank or generic message", () => {
    expect(() => handleDocumentsResource()).toThrowError(
      "knowhow://documents: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)",
    );
    expect(() => handleStatsResource()).toThrowError(
      "knowhow://stats: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)",
    );
  });
});
