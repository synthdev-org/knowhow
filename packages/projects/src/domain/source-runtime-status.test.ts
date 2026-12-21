import { describe, expect, it } from "vitest";

import { deriveSourceRuntimeStatus, type SourceRuntimeStatusInput } from "./source-runtime-status.js";

const base: SourceRuntimeStatusInput = { runtimeEnabled: true, projectActive: true, sourceActive: true, shadowed: false, health: undefined };
const health = (h: Partial<NonNullable<SourceRuntimeStatusInput["health"]>>) => ({
  status: "healthy" as const,
  cursor: "c",
  lastIncrementalAt: "2026-01-01T00:00:00Z",
  ...h,
});

describe("deriveSourceRuntimeStatus", () => {
  it.each([
    ["no sync-state row", {}, "pending_first_sync"],
    ["never_synced row", { health: health({ status: "never_synced", cursor: null, lastIncrementalAt: null }) }, "pending_first_sync"],
    ["first backfill paging", { health: health({ lastIncrementalAt: null }) }, "syncing"],
    ["synced", { health: health({}) }, "healthy"],
    ["recent error", { health: health({ status: "recent_error" }) }, "failing"],
    ["quarantined", { health: health({ status: "quarantined" }) }, "quarantined"],
    ["shadowed by env", { shadowed: true, health: health({}) }, "shadowed"],
    ["flag off", { runtimeEnabled: false }, "runtime_disabled"],
    ["project disabled", { projectActive: false }, "runtime_disabled"],
    ["source disabled", { sourceActive: false }, "runtime_disabled"],
    ["type not registered (flag off after sources existed)", { typeAvailable: false, health: health({}) }, "unavailable"],
    ["type not registered but project disabled", { typeAvailable: false, projectActive: false }, "runtime_disabled"],
    ["type registered", { typeAvailable: true, health: health({}) }, "healthy"],
  ] as const)("%s -> %s", (_name, patch, expected) => {
    expect(deriveSourceRuntimeStatus({ ...base, ...patch })).toBe(expected);
  });

  it("disabled beats shadowed and any stale health row", () => {
    expect(deriveSourceRuntimeStatus({ ...base, sourceActive: false, shadowed: true, health: health({ status: "quarantined" }) })).toBe("runtime_disabled");
  });
});
