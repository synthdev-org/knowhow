import { describe, expect, it } from "vitest";

import { membershipToClusters } from "./membership.js";

describe("membershipToClusters", () => {
  it("returns [] for an empty membership matrix", () => {
    expect(membershipToClusters([], 0.1)).toEqual([]);
  });

  it("assigns each vector to every cluster whose probability clears the threshold", () => {
    const membership = [
      [0.9, 0.05],
      [0.05, 0.9],
      [0.5, 0.5],
    ];

    const clusters = membershipToClusters(membership, 0.1);

    expect(clusters).toEqual([
      [0, 2],
      [1, 2],
    ]);
  });

  it("allows a vector to appear in more than one cluster — soft membership", () => {
    const membership = [[0.2, 0.3, 0.15]];

    const clusters = membershipToClusters(membership, 0.1);

    expect(clusters).toEqual([[0], [0], [0]]);
  });

  it("drops a cluster left with zero members after thresholding", () => {
    const membership = [
      [0.9, 0.02],
      [0.85, 0.03],
    ];

    const clusters = membershipToClusters(membership, 0.1);

    expect(clusters).toEqual([[0, 1]]); // the second (all-below-threshold) cluster is dropped
  });

  it("falls back to the argmax cluster for a vector below threshold everywhere, rather than dropping it", () => {
    const membership = [
      [0.09, 0.06],
      [0.9, 0.05],
    ];

    const clusters = membershipToClusters(membership, 0.1);

    // Vector 0 clears no threshold anywhere — falls back to its argmax (cluster 0).
    expect(clusters[0]).toContain(0);
    expect(clusters[0]).toContain(1);
  });
});
