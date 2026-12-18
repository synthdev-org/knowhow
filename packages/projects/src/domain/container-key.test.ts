import { describe, expect, it } from "vitest";

import { deriveContainerKey, sanitizeKeyBase } from "./container-key.js";

describe("deriveContainerKey", () => {
  it("uses the repo name when free", () => {
    expect(deriveContainerKey("chaptered", new Set())).toBe("chaptered");
  });

  it("suffixes -2, -3 on collisions", () => {
    expect(deriveContainerKey("chaptered", new Set(["chaptered"]))).toBe("chaptered-2");
    expect(deriveContainerKey("chaptered", new Set(["chaptered", "chaptered-2"]))).toBe("chaptered-3");
  });

  it("skips a suffix that is itself taken even when the base is free", () => {
    expect(deriveContainerKey("x", new Set(["x"]))).toBe("x-2");
    expect(deriveContainerKey("x", new Set(["x-2"]))).toBe("x");
  });

  it("sanitises odd directory names and never returns blank", () => {
    expect(sanitizeKeyBase("my repo (v2)")).toBe("my-repo-v2-");
    expect(sanitizeKeyBase("...")).toBe("repo");
    expect(sanitizeKeyBase("é")).toBe("repo");
    expect(sanitizeKeyBase("a".repeat(500)).length).toBeLessThanOrEqual(92);
  });
});
