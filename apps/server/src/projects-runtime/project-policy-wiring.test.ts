import { describe, expect, it, vi } from "vitest";

import { CREDENTIALED_SOURCE_TYPES } from "./compose-projects-credentialed.js";
import { PROJECT_CAPABLE_SOURCES, toContainerPolicyClearer, toProjectPolicyLookup } from "./project-policy-wiring.js";

describe("project policy wiring", () => {
  it("the lookup delegates to the projects reader with the same arguments and propagates its failure", async () => {
    const reader = {
      policyForContainer: vi.fn().mockResolvedValueOnce({ llmEnrichment: false }).mockRejectedValueOnce(new Error("down")),
      llmOffContainers: vi.fn().mockResolvedValue([{ source: "code", containerKey: "k" }]),
      llmOnContainers: vi.fn().mockResolvedValue([{ source: "code", containerKey: "on" }]),
    };
    const lookup = toProjectPolicyLookup(reader);
    expect(await lookup.lookup("t", "code", "k")).toEqual({ llmEnrichment: false });
    expect(await lookup.llmOnContainers("t")).toEqual([{ source: "code", containerKey: "on" }]);
    expect(reader.policyForContainer).toHaveBeenCalledWith("t", "code", "k");
    await expect(lookup.lookup("t", "code", "k")).rejects.toThrow("down");
    expect(await lookup.llmOffContainers("t")).toEqual([{ source: "code", containerKey: "k" }]);
    expect(reader.llmOffContainers).toHaveBeenCalledWith("t");
  });

  it("the clearer deletes the container's policy row", async () => {
    const admin = { delete: vi.fn(async () => ({ stampsPending: false })), restamp: vi.fn(async () => ({ stampsPending: false })) };
    await toContainerPolicyClearer(admin).clear("t", "code", "k");
    expect(admin.delete).toHaveBeenCalledWith("t", "code", "k", undefined);
    await toContainerPolicyClearer(admin).clear("t", "code", "k", { restamp: false });
    expect(admin.delete).toHaveBeenLastCalledWith("t", "code", "k", { restamp: false });
  });

  it("the clearer maps restamp to the admin port and propagates its failure", async () => {
    const admin = { delete: vi.fn(), restamp: vi.fn().mockResolvedValueOnce({ stampsPending: true }).mockRejectedValueOnce(new Error("down")) };
    const clearer = toContainerPolicyClearer(admin);
    await clearer.restamp("t", "code", "k");
    expect(admin.restamp).toHaveBeenCalledWith("t", "code", "k");
    await expect(clearer.restamp("t", "code", "k")).rejects.toThrow("down");
  });

  it("the project-capable set is code plus the Phase 8 credentialed types", () => {
    expect([...PROJECT_CAPABLE_SOURCES]).toEqual(["code", "confluence", "slack", "github"]);
  });
});

describe("fail-closed law (Phase 8): every source type a project can own is in the policy tier's set", () => {
  it.each(CREDENTIALED_SOURCE_TYPES)("%s", (type) => {
    expect(PROJECT_CAPABLE_SOURCES.has(type)).toBe(true);
  });
  it("code stays", () => expect(PROJECT_CAPABLE_SOURCES.has("code")).toBe(true));
});
