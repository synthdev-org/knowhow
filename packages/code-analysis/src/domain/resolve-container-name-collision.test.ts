import { describe, expect, it } from "vitest";

import { resolveContainerNameCollision } from "./resolve-container-name-collision.js";

describe("resolveContainerNameCollision", () => {
  it("returns null for zero candidates", () => {
    expect(resolveContainerNameCollision([])).toBeNull();
  });

  it("returns the sole candidate when there is exactly one", () => {
    const candidates = [{ containerId: "acme/repo#main", repo: "acme/repo", branch: "main" }];
    expect(resolveContainerNameCollision(candidates)).toEqual({ containerId: "acme/repo#main" });
  });

  it("picks the lexicographically-smallest containerId among multiple candidates", () => {
    const candidates = [
      { containerId: "acme/zeta#main", repo: "acme/zeta", branch: "main" },
      { containerId: "acme/alpha#main", repo: "acme/alpha", branch: "main" },
      { containerId: "acme/mid#main", repo: "acme/mid", branch: "main" },
    ];
    expect(resolveContainerNameCollision(candidates)).toEqual({ containerId: "acme/alpha#main" });
  });

  it("is order-independent — same winner regardless of input ordering", () => {
    const a = { containerId: "acme/a#main", repo: "acme/a", branch: "main" };
    const b = { containerId: "acme/b#main", repo: "acme/b", branch: "main" };
    expect(resolveContainerNameCollision([a, b])).toEqual({ containerId: "acme/a#main" });
    expect(resolveContainerNameCollision([b, a])).toEqual({ containerId: "acme/a#main" });
  });

  it("does not mutate the input array", () => {
    const candidates = [
      { containerId: "acme/b#main", repo: "acme/b", branch: "main" },
      { containerId: "acme/a#main", repo: "acme/a", branch: "main" },
    ];
    const snapshot = [...candidates];
    resolveContainerNameCollision(candidates);
    expect(candidates).toEqual(snapshot);
  });
});
