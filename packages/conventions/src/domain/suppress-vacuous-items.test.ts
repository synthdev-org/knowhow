import { describe, expect, it } from "vitest";

import type { MeasuredItem } from "./dtos.js";
import type { ClaimTemplate } from "./measure/module.js";
import type { ClaimSubject } from "./render-claim.js";
import { restatesDirectoryName } from "./measure/shared.js";
import { suppressVacuousItems } from "./suppress-vacuous-items.js";

const m = (id: string, n: number, d: number): ClaimSubject => ({ kind: "measured", item: { id, label: "x", numerator: n, denominator: d, examples: [] } as MeasuredItem });
const run = (subjects: ClaimSubject[], packages: number) => suppressVacuousItems(subjects, { packages });
const reasons = (subjects: ClaimSubject[], packages: number) => Object.fromEntries(run(subjects, packages).suppressed.map((s) => [s.id, s.reason]));

describe("suppressVacuousItems", () => {
  it("drops every package-scoped item on a 2-package repo like the holdout, keeps role-scoped ones", () => {
    const subjects = [
      m("env:vars-read-by-one-package", 14, 14),
      m("env:vars-with-package-exclusive-prefix", 11, 14),
      m("package:has-barrel", 0, 2),
      m("package:has-tests", 2, 2),
      m("test:file-pattern:.spec", 148, 235),
      m("interface:declared-in-role:app", 42, 82),
      { kind: "package-graph", graph: { packages: 2, edges: 0, cycles: [] } } as ClaimSubject,
      { kind: "layering", scope: "package", result: { crossUnitEdges: 40, violations: 0, violationShare: 0, pairs: [] } } as ClaimSubject,
    ];
    const { kept, suppressed } = run(subjects, 2);
    expect(suppressed.map((s) => s.id).sort()).toEqual(["env:vars-read-by-one-package", "env:vars-with-package-exclusive-prefix", "layering:package", "package-graph", "package:has-barrel", "package:has-tests"]);
    expect(new Set(suppressed.map((s) => s.reason))).toEqual(new Set(["few_packages"]));
    expect(kept).toHaveLength(2);
  });

  it("keeps the same items on a 35-package repo", () => {
    const subjects = [m("env:vars-read-by-one-package", 129, 165), m("package:has-barrel", 32, 35), m("package:has-colocated-test", 35, 35), { kind: "package-graph", graph: { packages: 35, edges: 120, cycles: [] } } as ClaimSubject];
    expect(run(subjects, 35).suppressed).toEqual([]);
  });

  it("applies the threshold exactly at 3 packages", () => {
    expect(Object.keys(reasons([m("package:has-tests", 2, 3)], 2))).toHaveLength(1);
    expect(Object.keys(reasons([m("package:has-tests", 2, 3)], 3))).toHaveLength(0);
  });

  it("drops a population under 3 and a unanimous result under 5, keeps 5 unanimous and 4 mixed", () => {
    const r = reasons([m("test:file-pattern:.test", 2, 2), m("test:file-pattern:.spec", 4, 4), m("test:file-pattern:.x", 5, 5), m("test:file-pattern:.y", 3, 4), m("test:file-pattern:.z", 0, 3)], 35);
    expect(r).toEqual({ "test:file-pattern:.test": "min_population", "test:file-pattern:.spec": "small_unanimous", "test:file-pattern:.z": "small_unanimous" });
  });

  it("drops a package graph with no edges and a direction pair with fewer than 3 edges", () => {
    const pair = (aToB: number, bToA: number) => ({ a: "x", b: "y", aToB, bToA, relation: "one-way" as const, violations: 0, examples: [] });
    const r = reasons(
      [
        { kind: "package-graph", graph: { packages: 5, edges: 0, cycles: [] } },
        { kind: "direction", scope: "package", pair: pair(2, 0) },
        { kind: "direction", scope: "layer", pair: { ...pair(5, 0), a: "p", b: "q" } },
      ],
      5,
    );
    expect(r).toEqual({ "package-graph": "no_edges", "direction:package:x<->y": "min_population" });
  });

  // Judge defect 3 (v2 run): one-way pairs of 3-4 edges (K031 4, K039 3, H019 3) were kept and scored TRIVIAL-TRUE.
  it.each<[number, number, string | undefined]>([
    [2, 0, "min_population"],
    [3, 0, "small_direction"],
    [0, 4, "small_direction"],
    [4, 0, "small_direction"],
    [3, 1, "small_direction"],
    [2, 2, "small_direction"],
    [5, 0, undefined],
    [4, 1, undefined],
    [59, 0, undefined],
  ])("direction pair %i/%i -> %s", (aToB, bToA, expected) => {
    const p = { a: "x", b: "y", aToB, bToA, relation: "one-way" as const, violations: 0, examples: [] };
    expect(reasons([{ kind: "direction", scope: "layer", pair: p }], 35)["direction:layer:x<->y"]).toBe(expected);
  });

  it("does not depend on input order", () => {
    const subjects = [m("package:has-tests", 2, 2), m("package:has-barrel", 30, 35), m("test:file-pattern:.test", 800, 847)];
    const a = run(subjects, 35);
    const b = run([...subjects].reverse(), 35);
    expect(new Set(b.kept.map((s) => (s as { item: MeasuredItem }).item.id))).toEqual(new Set(a.kept.map((s) => (s as { item: MeasuredItem }).item.id)));
    expect(b.suppressed.map((s) => s.id).sort()).toEqual(a.suppressed.map((s) => s.id).sort());
  });
});

describe("template-driven vacuity (registered measure modules)", () => {
  const tpl = (match: string, over: Partial<ClaimTemplate> = {}): ClaimTemplate => ({ match, kind: "k", title: "K", subject: "s", rest: "r", exampleKind: "satisfying", nonDiscoverable: true, ...over });
  const withTemplates = (subjects: ClaimSubject[], templates: ClaimTemplate[], packages = 10) => Object.fromEntries(suppressVacuousItems(subjects, { packages, templates }).suppressed.map((s) => [s.id, s.reason]));

  it.each<[string, number, number, number | undefined, string | undefined]>([
    ["N under the floor", 0, 12, 1, "below_presence_floor"],
    ["N under a floor of 3", 2, 12, 3, "below_presence_floor"],
    ["N at the floor", 3, 12, 3, undefined],
    ["no floor is no change (0 of 12 is not unanimous-small at M=12)", 0, 12, undefined, undefined],
    ["a tiny population is still reported as such, before the floor", 0, 2, 1, "min_population"],
  ])("%s", (_n, n, d, floor, reason) => {
    const out = withTemplates([m("x:item", n, d)], [tpl("x:item", { ...(floor !== undefined ? { presenceFloor: floor } : {}) })]);
    expect(out["x:item"]).toBe(reason);
  });

  it("package-scopes from the template, not from the legacy id regex, when a template exists", () => {
    const subjects = [m("x:scoped", 5, 9), m("x:free", 5, 9), m("package:has-barrel", 5, 9)];
    const out = withTemplates(subjects, [tpl("x:scoped", { packageScoped: true }), tpl("x:free")], 2);
    expect(out).toEqual({ "x:scoped": "few_packages", "package:has-barrel": "few_packages" }); // a template-less legacy id still uses the legacy regex
  });

  it("a template can un-scope an id the legacy regex would have scoped", () => {
    expect(withTemplates([m("package:has-barrel", 5, 9)], [tpl("package:has-barrel")], 2)).toEqual({});
  });
});

// T6 (agent-assessed 2026-12-19; owner may overrule): a template may say its tail restates the directory it sits in. The sentence is
// dropped, the item stays in `kept` so the pattern engine still reads it.
describe("restates_directory_name", () => {
  const tpl = { match: /^x:suffix:(.+)$/, kind: "k", title: "T", subject: "classes", rest: "end in X", exampleKind: "satisfying", nonDiscoverable: true, vacuousTail: (tail: string) => restatesDirectoryName(...(tail.split(":") as [string, string])) } as const;
  const subject = (tail: string): ClaimSubject => ({ kind: "measured", item: { id: `x:suffix:${tail}`, label: "x", numerator: 6, denominator: 9, examples: [] } });
  it.each<[string, boolean]>([
    ["providers:Provider", true],
    ["reporting:Reporter", true],
    ["controllers:Controller", true],
    ["api:Api", true],
    ["domain:Entity", false],
    ["services:Handler", false],
  ])("%s -> restates %s", (tail, restates) => {
    const out = suppressVacuousItems([subject(tail)], { packages: 5, templates: [tpl] });
    expect(out.kept).toHaveLength(1);
    expect(out.sentenceSuppressed.map((s) => s.reason)).toEqual(restates ? ["restates_directory_name"] : []);
  });
});
