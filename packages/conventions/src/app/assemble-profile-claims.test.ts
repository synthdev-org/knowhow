import { describe, expect, it } from "vitest";

import { defaultSelection, informativenessScore, MAX_PER_KIND_DEFAULT, rankClaims } from "../domain/claim-informativeness.js";
import type { LayeringPair, LayeringResult, MeasuredItem } from "../domain/dtos.js";
import { claimSubjectsFrom, renderClaim, type ClaimEvidence } from "../domain/render-claim.js";
import { assembleProfileClaims, DEFAULT_NAMES } from "./assemble-profile-claims.js";

const it_ = (id: string, n: number, m: number, examples: string[] = []): MeasuredItem => ({ id, label: "x", numerator: n, denominator: m, examples });
const pair = (a: string, b: string, aToB: number, bToA: number): LayeringPair => ({ a, b, aToB, bToA, relation: aToB > 0 && bToA > 0 ? (aToB === bToA ? "mutual" : "dominant") : "one-way", violations: 0, examples: [] });
const layering = (...pairs: LayeringPair[]): LayeringResult => ({ crossUnitEdges: pairs.reduce((n, p) => n + p.aToB + p.bToA, 0), violations: 0, violationShare: 0, pairs });

const big: ClaimEvidence = {
  measured: [
    it_("import-boundary:cross-package-via-entry", 381, 381, []),
    it_("data:tables-written-only-by-creating-package", 46, 49, ["t <- a,b"]),
    it_("env:vars-with-package-exclusive-prefix", 150, 151),
    it_("interface:implemented-only-outside-declaring-role", 93, 99, ["pkg#Port"]),
    it_("compose:instantiations-outside-own-package", 144, 160),
    it_("package:has-colocated-test", 35, 35),
    it_("package:has-readme", 20, 35),
    it_("test:file-pattern:.test", 821, 847),
    it_("test:file-pattern:.spec", 20, 847),
    it_("test:colocated-with-source", 592, 847),
    it_("test:imports-module:vitest", 783, 847),
    it_("env:unresolved-dynamic-reads", 3, 56),
  ],
  packageGraph: { packages: 35, edges: 120, cycles: [] },
  packageLayering: layering(pair("a", "b", 9, 0)),
  layerLayering: layering(pair("app", "domain", 511, 0), pair("adapters", "app", 40, 2)),
};
const tiny: ClaimEvidence = {
  measured: [it_("env:vars-read-by-one-package", 14, 14), it_("package:has-barrel", 0, 2), it_("package:has-tests", 2, 2), it_("test:file-pattern:.spec", 148, 235), it_("test:colocated-with-source", 118, 235), it_("interface:declared-in-role:app", 42, 82)],
  packageGraph: { packages: 2, edges: 0, cycles: [] },
  packageLayering: layering(),
  layerLayering: layering(pair("data", "routes", 0, 52), pair("models", "routes", 0, 59)),
};

describe("default selection", () => {
  const r = assembleProfileClaims(big);

  it("ranks every non-discoverable claim before any discoverable one", () => {
    const flags = r.claims.map((c) => c.nonDiscoverable);
    expect(flags).toEqual([...flags].sort((a, b) => Number(b) - Number(a)));
    expect(r.claims.some((c) => c.nonDiscoverable)).toBe(true);
    expect(r.claims.some((c) => !c.nonDiscoverable)).toBe(true);
  });

  it("takes at most two claims per kind and never the diagnostic dynamic-reads item", () => {
    const perKind = new Map<string, number>();
    for (const c of r.claims) perKind.set(c.kind, (perKind.get(c.kind) ?? 0) + 1);
    expect(Math.max(...perKind.values())).toBeLessThanOrEqual(MAX_PER_KIND_DEFAULT);
    expect(r.claims.map((c) => c.evidenceItemId)).not.toContain("env:unresolved-dynamic-reads");
  });

  it("uses fixed per-kind names, and no model text", () => {
    for (const c of r.claims) {
      expect(c.textSource).toBe("default");
      expect(c.name).toBe(DEFAULT_NAMES[c.kind]);
      expect(c.howToFollow).toBeUndefined();
    }
  });

  it("does not depend on evidence order", () => {
    const shuffled: ClaimEvidence = { ...big, measured: [...big.measured].reverse(), layerLayering: layering(...[...big.layerLayering.pairs].reverse()) };
    expect(assembleProfileClaims(shuffled)).toEqual(r);
  });

  it("honours maxItems", () => {
    expect(assembleProfileClaims(big, undefined, { maxItems: 3 }).claims).toHaveLength(3);
  });
});

describe("a 2-package repo like the holdout", () => {
  const r = assembleProfileClaims(tiny);
  it("suppresses the package-scoped trivia and keeps the facts that are about this repo", () => {
    expect(r.suppressed.map((s) => s.id)).toEqual(expect.arrayContaining(["env:vars-read-by-one-package", "package:has-barrel", "package:has-tests", "package-graph"]));
    expect(r.claims.map((c) => c.evidenceItemId)).not.toContain("package:has-tests");
  });
  it("renders the routes direction from the real counts, so it cannot call routes a leaf", () => {
    const text = r.claims.find((c) => c.evidenceItemId === "direction:layer:data<->routes")!.text;
    expect(text).toBe("Layer 'routes' imports layer 'data' in 52 edges; layer 'data' has 0 import edges back to layer 'routes'.");
    expect(r.claims.map((c) => c.text).join(" ")).not.toMatch(/leaf/);
  });
  it("states 63% test naming as 'some' with its exact count, never 'most'", () => {
    const c = r.claims.find((x) => x.evidenceItemId === "test:file-pattern:.spec")!;
    expect(c.text).toBe("Some test files are named with the '.spec' pattern (148 of 235).");
  });
});

describe("a model selection", () => {
  const id = "interface:implemented-only-outside-declaring-role";
  const good = { itemId: id, name: "Ports live apart from their adapters", howToFollow: "Declare a new port where its consumer lives and implement it elsewhere." };

  it("keeps the system-rendered fact and attaches the guarded name and gloss", () => {
    const r = assembleProfileClaims(big, { items: [good] });
    expect(r.rejected).toEqual([]);
    expect(r.claims).toHaveLength(1);
    expect(r.claims[0]).toMatchObject({ evidenceItemId: id, name: good.name, howToFollow: good.howToFollow, textSource: "model", numerator: 93, denominator: 99 });
    expect(r.claims[0]!.text).toBe("Most repo-declared interfaces that have an implementing class have all implementations in a different directory role than the declaration (93 of 99).");
  });

  it("refuses a name that smuggles a number or a quantifier, and reports why", () => {
    const r = assembleProfileClaims(big, { items: [{ ...good, name: "Almost all ports are separate" }, { ...good, itemId: "import-boundary:cross-package-via-entry", howToFollow: "Packages import through the entry." }] });
    expect(r.claims).toEqual([]);
    expect(r.rejected.map((x) => x.reason)).toEqual(["quantifier_word", "direction_word"]);
  });

  it("rejects unknown, suppressed and duplicate items and any beyond the limit", () => {
    const r = assembleProfileClaims(tiny, { items: [{ ...good, itemId: "nope" }, { ...good, itemId: "package:has-tests" }, { ...good, itemId: "test:colocated-with-source" }, { ...good, itemId: "test:colocated-with-source" }, { ...good, itemId: "test:file-pattern:.spec" }] }, { maxItems: 1 });
    expect(r.rejected.map((x) => x.reason)).toEqual(["unknown_item", "suppressed_item", "duplicate_item", "over_limit"]);
    expect(r.claims.map((c) => c.evidenceItemId)).toEqual(["test:colocated-with-source"]);
  });

  it("rejects an identifier the cited item does not contain and accepts one it does", () => {
    const withId = { ...good, howToFollow: "Add the port next to pkg like the others." };
    expect(assembleProfileClaims(big, { items: [{ ...good, howToFollow: "Add it to billing_ledger." }] }).rejected[0]!.reason).toBe("unknown_identifier");
    expect(assembleProfileClaims(big, { items: [withId] }).rejected).toEqual([]);
  });

  it("publishes in the system's ranking, not the model's selection order", () => {
    const a = { ...good, itemId: "test:colocated-with-source" };
    const b = { ...good, itemId: id };
    const r1 = assembleProfileClaims(big, { items: [a, b] }).claims.map((c) => c.evidenceItemId);
    const r2 = assembleProfileClaims(big, { items: [b, a] }).claims.map((c) => c.evidenceItemId);
    expect(r1).toEqual(r2);
    expect(r1[0]).toBe(id);
  });
});

describe("informativeness", () => {
  const c = (id: string, n: number, m: number) => renderClaim({ kind: "measured", item: it_(id, n, m) })!;
  it("scores strength plus capped evidence mass", () => {
    expect(informativenessScore(c("data:tables-written-only-by-creating-package", 7, 7))).toBeCloseTo(2 + 1, 5);
    expect(informativenessScore(c("data:tables-written-only-by-creating-package", 1, 1000))).toBeCloseTo(-1 + 3, 5);
    expect(informativenessScore(c("data:tables-written-only-by-creating-package", 0, 63))).toBeCloseTo(1 + 2, 5);
  });
  it("ranks discoverable facts after a weaker non-discoverable one", () => {
    const strong = c("package:has-colocated-test", 35, 35);
    const weak = c("data:tables-written-only-by-creating-package", 9, 49);
    expect(rankClaims([strong, weak]).map((x) => x.evidenceItemId)).toEqual([weak.evidenceItemId, strong.evidenceItemId]);
    expect(defaultSelection([strong, weak], 1)[0]!.evidenceItemId).toBe(weak.evidenceItemId);
  });
  it("renders every subject deterministically", () => {
    const once = claimSubjectsFrom(big).map((s) => renderClaim(s)?.id);
    expect(claimSubjectsFrom(big).map((s) => renderClaim(s)?.id)).toEqual(once);
  });
});
