import { describe, expect, it } from "vitest";

import { checkClaimScope, checkDirectionClaim, type Quantifier, type ScopedClaim } from "./claim-scope.js";
import type { LayeringPair, MeasuredItem } from "./dtos.js";

const item = (n: number, m: number, id = "role:domain:has-errors-file"): MeasuredItem => ({ id, label: "x", numerator: n, denominator: m, examples: [] });
const claim = (quantifier: Quantifier, predicate: ScopedClaim["predicate"] = "holds", id = "role:domain:has-errors-file"): ScopedClaim => ({ evidenceItemId: id, quantifier, predicate });

describe("checkClaimScope", () => {
  it.each<[Quantifier, number, number, boolean]>([
    ["all", 24, 24, true],
    ["all", 23, 24, false],
    ["most", 17, 24, true], // 70.8%
    ["most", 16, 24, false], // 66.7%
    ["most", 7, 10, true], // exactly 70%
    ["some", 2, 10, true], // exactly 20%
    ["some", 4, 24, false], // 16.7%
    ["none", 0, 24, true],
    ["none", 1, 24, false],
  ])("%s with %i of %i -> supported=%s", (q, n, m, ok) => {
    expect(checkClaimScope(claim(q), item(n, m)).supported).toBe(ok);
  });

  it("rejects 'every domain has errors.ts' when 7 of 24 have one, and downgrades it to 'some'", () => {
    const v = checkClaimScope(claim("all"), item(7, 24));
    expect(v).toMatchObject({ supported: false, reason: "scope_exceeded", downgradeTo: "some" });
    expect(v.supported === false && v.message).toContain("7 of 24");
  });

  it("downgrades to 'most' when 20 of 24 hold and to nothing when only some units exist but under 20%", () => {
    expect(checkClaimScope(claim("all"), item(20, 24))).toMatchObject({ supported: false, downgradeTo: "most" });
    const low = checkClaimScope(claim("most"), item(1, 24));
    expect(low).toMatchObject({ supported: false, reason: "scope_exceeded" });
    expect("downgradeTo" in low).toBe(false);
  });

  it("rejects 'screens never import api' when the measurement shows 29 of 40 screens do", () => {
    const v = checkClaimScope(claim("none", "holds", "imports:screens->api"), item(29, 40, "imports:screens->api"));
    expect(v).toMatchObject({ supported: false, reason: "scope_exceeded", downgradeTo: "most" });
  });

  it("evaluates a 'lacks' predicate over the complement", () => {
    expect(checkClaimScope(claim("all", "lacks"), item(0, 5)).supported).toBe(true);
    expect(checkClaimScope(claim("none", "lacks"), item(5, 5)).supported).toBe(true);
    expect(checkClaimScope(claim("all", "lacks"), item(1, 5)).supported).toBe(false);
  });

  it.each([
    ["missing item", undefined, "unknown_evidence"],
    ["another item's id", item(3, 3, "other"), "unknown_evidence"],
    ["zero denominator", item(0, 0), "no_measurement"],
    ["numerator above denominator", item(5, 3), "no_measurement"],
  ] as const)("rejects %s", (_n, it_, reason) => {
    expect(checkClaimScope(claim("none"), it_)).toMatchObject({ supported: false, reason });
  });
});

describe("checkDirectionClaim", () => {
  const pair = (aToB: number, bToA: number): LayeringPair => ({ a: "adapters", b: "domain", aToB, bToA, relation: "dominant", violations: Math.min(aToB, bToA), examples: [] });

  it("supports the measured direction and rejects an inverted one", () => {
    expect(checkDirectionClaim({ from: "adapters", to: "domain" }, pair(9, 1))).toEqual({ supported: true });
    expect(checkDirectionClaim({ from: "domain", to: "adapters" }, pair(9, 1))).toMatchObject({ supported: false, reason: "inverted" });
  });

  it.each([
    ["mutual", pair(2, 2), "mutual"],
    ["no edges", pair(0, 0), "no_edges"],
  ] as const)("rejects %s", (_n, p, reason) => {
    expect(checkDirectionClaim({ from: "adapters", to: "domain" }, p)).toMatchObject({ supported: false, reason });
  });

  it("rejects a pair that was not measured", () => {
    expect(checkDirectionClaim({ from: "app", to: "domain" }, pair(1, 0))).toMatchObject({ supported: false, reason: "unknown_pair" });
    expect(checkDirectionClaim({ from: "app", to: "domain" }, undefined)).toMatchObject({ supported: false, reason: "unknown_pair" });
  });
});
