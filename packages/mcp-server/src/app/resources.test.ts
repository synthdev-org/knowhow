import { GetRelated, NOT_FOUND } from "@knowhow/search";
import { describe, expect, it, vi } from "vitest";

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

// R-10 on the graph resource (and, since it forwards into handleRelatedTool,
// knowhow_related): the guard lives in search/'s shared parseEntitySelector,
// so a REAL GetRelated over a faked IndexQuery proves the surface end to end.
describe("handleGraphResource aggregate-ref guard (R-10)", () => {
  const UUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
  function realGetRelated() {
    const resolveEntity = vi.fn(async () => []);
    const indexQuery = { resolveEntity } as unknown as ConstructorParameters<typeof GetRelated>[0]["indexQuery"];
    return { resolveEntity, getRelated: new GetRelated({ indexQuery }) };
  }
  const queryIdentity = identity;

  it.each([`summary:${UUID}`, `community:${UUID}`])("rejects %s as INVALID_ARGUMENT without touching the index", async (ref) => {
    const { resolveEntity, getRelated } = realGetRelated();
    await expect(
      handleGraphResource(ref, queryIdentity, { getRelated, compactFactContextEnabled: false }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(resolveEntity).not.toHaveBeenCalled();
  });

  it.each(["summary report", "summary:x", `Summary:${UUID}`, ` summary:${UUID}`, `summary%3A${UUID}`])(
    "resolves %j as a bare name (NOT_FOUND, never a 500)",
    async (ref) => {
      const { resolveEntity, getRelated } = realGetRelated();
      await expect(
        handleGraphResource(ref, queryIdentity, { getRelated, compactFactContextEnabled: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(resolveEntity).toHaveBeenCalledOnce();
    },
  );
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
