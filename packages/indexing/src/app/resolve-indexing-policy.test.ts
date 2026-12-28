import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveIndexingPolicy } from "./resolve-indexing-policy.js";

const REQ = { tenantId: "t", source: "code", containerKey: "c", language: null, documentId: "d" };

describe("resolveIndexingPolicy", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fails closed and logs an UnknownError when the resolver rejects with a non-Error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await resolveIndexingPolicy({ resolve: async () => Promise.reject("string failure") }, REQ);
    expect(result.unresolved).toBe(true);
    expect(result.policy.llmEnrichment).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: { name: "UnknownError", message: "string failure" } }));
  });

  it("overrides a resolver that says LLM on for source conventions (a tenant default of true cannot win)", async () => {
    const on = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true, layer2Requested: true, layer4Requested: true, resolvedFrom: { llmEnrichment: "tenant" as const, layer2Enabled: "tenant" as const, layer4Enabled: "tenant" as const } };
    const result = await resolveIndexingPolicy({ resolve: async () => on }, { ...REQ, source: "conventions" });
    expect(result.unresolved).toBe(false);
    expect(result.policy).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });

  it("counts the block at the caller: once for a forbidden source asked to enrich, never for an allowed source or an already-off policy", async () => {
    const on = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true, layer2Requested: true, layer4Requested: true, resolvedFrom: { llmEnrichment: "tenant" as const, layer2Enabled: "tenant" as const, layer4Enabled: "tenant" as const } };
    const off = { ...on, llmEnrichment: false, layer2Enabled: false, layer4Enabled: false };
    const blocked: string[] = [];
    await resolveIndexingPolicy({ resolve: async () => on }, { ...REQ, source: "agent-notes" }, (s) => blocked.push(s));
    await resolveIndexingPolicy({ resolve: async () => on }, REQ, (s) => blocked.push(s));
    await resolveIndexingPolicy({ resolve: async () => off }, { ...REQ, source: "conventions" }, (s) => blocked.push(s));
    expect(blocked).toEqual(["agent-notes"]);
  });
});
