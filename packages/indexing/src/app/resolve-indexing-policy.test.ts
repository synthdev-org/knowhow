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
});
