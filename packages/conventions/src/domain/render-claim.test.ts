import { describe, expect, it } from "vitest";

import { checkClaimScope } from "./claim-scope.js";
import type { LayeringPair, LayeringResult, MeasuredItem } from "./dtos.js";
import { informativenessScore } from "./claim-informativeness.js";
import type { ClaimTemplate } from "./measure/module.js";
import { registryTemplates } from "./measure/registry.js";
import { claimSubjectsFrom, renderClaim, renderDirectionClaim, type ClaimEvidence } from "./render-claim.js";

const item = (id: string, n: number, m: number, examples: string[] = []): MeasuredItem => ({ id, label: "x", numerator: n, denominator: m, examples });
const render = (id: string, n: number, m: number) => renderClaim({ kind: "measured", item: item(id, n, m) })!;
const pair = (a: string, b: string, aToB: number, bToA: number): LayeringPair => ({
  a,
  b,
  aToB,
  bToA,
  relation: aToB > 0 && bToA > 0 ? (aToB === bToA ? "mutual" : "dominant") : "one-way",
  violations: 0,
  examples: [],
});
const layering = (...pairs: LayeringPair[]): LayeringResult => ({ crossUnitEdges: pairs.reduce((n, p) => n + p.aToB + p.bToA, 0), violations: 0, violationShare: 0, pairs });

const ID = "data:tables-written-only-by-creating-package";

describe("renderClaim quantifier choice", () => {
  it.each<[number, number, string, string]>([
    [49, 49, "all", "All SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (49 of 49)."],
    [46, 49, "most", "Most SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (46 of 49)."],
    [34, 49, "some", "Some SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (34 of 49)."], // 69.4%, not most
    [10, 49, "some", "Some SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (10 of 49)."],
    [0, 49, "none", "No SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (0 of 49)."],
    [9, 49, "exact", "9 of 49 SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them."], // 18.4%
  ])("%i of %i -> %s", (n, m, q, text) => {
    const c = render(ID, n, m);
    expect(c.quantifier).toBe(q);
    expect(c.text).toBe(text);
  });

  it("never rounds up: 69.2% is 'some', 51% is 'some', 13.7% is only the exact share", () => {
    expect(render("interface:implemented-in-role:adapters", 83, 120).quantifier).toBe("some");
    expect(render("interface:declared-in-role:app", 42, 82).quantifier).toBe("some");
    const low = render("test:imports-module:@knowhow/tenancy", 116, 847);
    expect(low.quantifier).toBe("exact");
    expect(low.text).toBe("116 of 847 test files import '@knowhow/tenancy'.");
  });

  it("states the 70% and 20% boundaries exactly", () => {
    expect(render(ID, 7, 10).quantifier).toBe("most");
    expect(render(ID, 69, 100).quantifier).toBe("some");
    expect(render(ID, 2, 10).quantifier).toBe("some");
    expect(render(ID, 19, 100).quantifier).toBe("exact");
  });

  it("emits no quantifier the claim-scope checker would reject, for every N of M up to 60", () => {
    for (let m = 1; m <= 60; m++) {
      for (let n = 0; n <= m; n++) {
        const c = render(ID, n, m);
        if (c.quantifier === "all" || c.quantifier === "most" || c.quantifier === "some" || c.quantifier === "none") {
          expect(checkClaimScope({ evidenceItemId: ID, quantifier: c.quantifier, predicate: "holds" }, item(ID, n, m)).supported).toBe(true);
        } else {
          // exact: the share is non-zero and below 20%, so no quantifier word is supportable
          expect(n / m).toBeGreaterThan(0);
          expect(n / m).toBeLessThan(0.2);
        }
        expect(c.text).toMatch(c.quantifier === "exact" ? new RegExp(`^${n} of ${m} `) : new RegExp(`\\(${n} of ${m}\\)\\.$`));
      }
    }
  });

  it("refuses an item with no usable measurement or no template", () => {
    expect(renderClaim({ kind: "measured", item: item(ID, 0, 0) })).toBeUndefined();
    expect(renderClaim({ kind: "measured", item: item(ID, 5, 4) })).toBeUndefined();
    expect(renderClaim({ kind: "measured", item: item("something:new", 3, 4) })).toBeUndefined();
  });

  it("carries the evidence id, a stable claim id, the exact numbers, and escaped examples", () => {
    const c = renderClaim({ kind: "measured", item: item(ID, 46, 49, ["a <- b", "x`y"]) })!;
    expect(c).toMatchObject({ id: `claim:${ID}`, evidenceItemId: ID, numerator: 46, denominator: 49, exampleKind: "exceptions" });
    expect(c.examples).toEqual(["a ?- b", "x?y"]);
  });
});

describe("renderClaim templates, one per item kind", () => {
  const cases: [string, number, number, string, boolean][] = [
    ["import-boundary:cross-package-via-entry", 381, 381, "All cross-package imports (distinct file and specifier) reach the imported package through its public entry (381 of 381).", true],
    ["import-boundary:imported-packages-never-deep-imported", 31, 31, "All imported packages are never reached through a deep path by another package (31 of 31).", true],
    ["data:tables-referenced-by-other-packages", 12, 49, "Some SQL tables created in .sql files are referenced in SQL statements by a package other than their creator (12 of 49).", true],
    ["env:vars-read-by-one-package", 129, 165, "Most environment variables (literal reads in non-test source) are read by exactly one package (129 of 165).", true],
    ["env:vars-with-package-exclusive-prefix", 150, 151, "Most environment variables (literal reads in non-test source) have a leading PREFIX_ segment that only one package reads (150 of 151).", true],
    ["interface:declared-in-role:domain", 460, 1304, "Some interface declarations are located in a 'domain' directory (460 of 1304).", false],
    ["interface:implemented-in-role:.", 4, 10, "Some classes implementing a repo-declared interface are located in a package-root directory (4 of 10).", false],
    ["interface:implemented-only-outside-declaring-role", 93, 99, "Most repo-declared interfaces that have an implementing class have all implementations in a different directory role than the declaration (93 of 99).", true],
    ["compose:instantiations-outside-own-package", 144, 160, "Most instantiations of interface-implementing classes are made from a package other than the class's own (144 of 160).", true],
    ["compose:cross-package-instantiations-in-top-package", 143, 144, "Most cross-package instantiations of interface-implementing classes are made from a single package (143 of 144).", true],
    ["compose:instantiation-sites-in-role:adapters", 3, 6, "Some instantiations of interface-implementing classes are made from a 'adapters' directory (3 of 6).", false],
    ["package:has-barrel", 32, 35, "Most packages with non-test source files have an index file at their root, src or lib (32 of 35).", false],
    ["package:has-colocated-test", 35, 35, "All packages with non-test source files have a test file beside a source file of the same stem (35 of 35).", false],
    ["role:domain:has-errors-file", 7, 24, "Some 'domain' directories (one per package) contain an errors/exceptions file at any depth (7 of 24).", false],
    ["test:file-pattern:.test", 821, 847, "Most test files are named with the '.test' pattern (821 of 847).", false],
    ["test:file-pattern:__tests__-dir", 83, 232, "Some test files are located in a '__tests__' directory (83 of 232).", false],
    ["test:file-pattern:other", 2, 232, "2 of 232 test files match none of the .test, .spec or __tests__ patterns.", false],
    ["test:colocated-with-source", 592, 847, "Some test files sit beside a source file of the same stem (592 of 847).", false],
    ["test:imports-module:vitest", 783, 847, "Most test files import 'vitest' (783 of 847).", true],
  ];
  it.each(cases)("%s", (id, n, m, text, nonDiscoverable) => {
    const c = render(id, n, m);
    expect(c.text).toBe(text);
    expect(c.nonDiscoverable).toBe(nonDiscoverable);
  });

  it("both composition-root sentences about `new X(` carry the interface-implementing scope (judge defect 2)", () => {
    for (const id of ["compose:instantiations-outside-own-package", "compose:cross-package-instantiations-in-top-package"]) {
      expect(render(id, 3, 6).text).toContain("of interface-implementing classes");
    }
  });

  it("renders the package graph with its exact edge count and any cycles", () => {
    const clean = renderClaim({ kind: "package-graph", graph: { packages: 35, edges: 120, cycles: [] } })!;
    expect(clean.text).toBe("All packages are outside any import cycle (35 of 35). The graph has 120 package-to-package import edges.");
    const cyc = renderClaim({ kind: "package-graph", graph: { packages: 10, edges: 20, cycles: [["a", "b"]] } })!;
    expect(cyc.text).toBe("Most packages are outside any import cycle (8 of 10). The graph has 20 package-to-package import edges. Cycles: a, b.");
  });

  it("renders layering shares from edges that do not go against the dominant direction", () => {
    const l = renderClaim({ kind: "layering", scope: "layer", result: { crossUnitEdges: 1070, violations: 2, violationShare: 2 / 1070, pairs: [] } })!;
    expect(l.text).toBe("Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (1068 of 1070).");
    expect(l.text).not.toMatch(/\ball\b|strict/i);
  });
});

describe("direction claims are pair-checked by construction", () => {
  const result = layering(pair("api", "web", 0, 12), pair("data", "models", 7, 7), pair("a", "b", 9, 2));

  it("one-way: states the real direction from the edge counts, whichever way the caller names the pair", () => {
    const x = renderDirectionClaim("package", "web", "api", result);
    const y = renderDirectionClaim("package", "api", "web", result);
    expect(x.text).toBe("Package 'web' imports package 'api' in 12 edges; package 'api' has 0 import edges back to package 'web'.");
    expect(y).toEqual(x);
    expect(x.text).not.toMatch(/'api' imports/);
  });

  it("mutual: neither direction is dominant", () => {
    expect(renderDirectionClaim("layer", "models", "data", result).text).toBe("Layer 'data' and layer 'models' import each other equally (7 edges each way); neither direction is dominant.");
  });

  it("dominant: both directions with their counts", () => {
    expect(renderDirectionClaim("package", "b", "a", result).text).toBe("Package 'a' imports package 'b' in 9 edges and package 'b' imports package 'a' in 2 edges; package 'a' to package 'b' is the dominant direction.");
  });

  it("no edge: says no edges were measured, never a direction", () => {
    const c = renderDirectionClaim("package", "x", "y", result);
    expect(c.text).toBe("No import edges were measured between package 'x' and package 'y'.");
    expect(c.denominator).toBe(0);
  });

  it("never states the inverted direction for any counts", () => {
    for (let ab = 0; ab <= 6; ab++) {
      for (let ba = 0; ba <= 6; ba++) {
        const t = renderClaim({ kind: "direction", scope: "package", pair: pair("m", "n", ab, ba) })!.text;
        if (ab > ba) expect(t.startsWith("Package 'm' imports")).toBe(true);
        else if (ba > ab) expect(t.startsWith("Package 'n' imports")).toBe(true);
        else expect(t).not.toMatch(/imports package/);
      }
    }
  });

  it("renders the package-root layer by name instead of a bare dot", () => {
    expect(renderDirectionClaim("layer", ".", "routes", layering(pair(".", "routes", 63, 0))).text).toBe("The package-root layer imports layer 'routes' in 63 edges; layer 'routes' has 0 import edges back to the package-root layer.");
  });
});

describe("order independence", () => {
  const evidence = (items: MeasuredItem[], pairs: LayeringPair[]): ClaimEvidence => ({
    measured: items,
    packageGraph: { packages: 4, edges: 3, cycles: [] },
    packageLayering: layering(...pairs),
    layerLayering: layering(),
  });
  it("subjects and rendered text do not depend on input order", () => {
    const items = [item(ID, 46, 49), item("package:has-tests", 3, 4), item("test:colocated-with-source", 5, 9)];
    const pairs = [pair("a", "b", 3, 0), pair("a", "c", 2, 2), pair("b", "c", 0, 5)];
    const render1 = claimSubjectsFrom(evidence(items, pairs)).map((s) => renderClaim(s)?.text);
    const render2 = claimSubjectsFrom(evidence([...items].reverse(), [...pairs].reverse())).map((s) => renderClaim(s)?.text);
    expect(render2).toEqual(render1);
  });
});

describe("registered templates (the measure-module seam)", () => {
  const tpl = (match: string | RegExp, over: Partial<ClaimTemplate> = {}): ClaimTemplate => ({ match, kind: "toy", title: "Toy", subject: "things", rest: "are fine", exampleKind: "satisfying", nonDiscoverable: true, ...over });
  const renderWith = (id: string, n: number, m: number, templates: ClaimTemplate[]) => renderClaim({ kind: "measured", item: item(id, n, m) }, templates);

  it("renders an id only a template knows, through the same quantifier rules, and the kind is the template's", () => {
    expect(renderWith("toy:x", 5, 6, [tpl("toy:x")])).toMatchObject({ kind: "toy", text: "Most things are fine (5 of 6).", quantifier: "most", nonDiscoverable: true });
    expect(renderWith("toy:x", 6, 6, [tpl("toy:x")])!.text).toBe("All things are fine (6 of 6).");
    expect(renderWith("toy:x", 1, 6, [tpl("toy:x")])!.text).toBe("1 of 6 things are fine."); // never rounded up
  });

  it("an id nobody knows still has no claim (the system never writes a sentence it has no template for)", () => {
    expect(renderWith("toy:unknown", 5, 6, [tpl("toy:x")])).toBeUndefined();
  });

  it("a registered template takes precedence over the built-in switch for the same id; without it the built-in wins", () => {
    expect(renderWith(ID, 49, 49, [tpl(ID, { subject: "tables" })])!.text).toBe("All tables are fine (49 of 49).");
    expect(renderWith(ID, 49, 49, [])!.kind).toBe("data-ownership");
  });

  it("an exact template beats a pattern that also matches, whatever their order", () => {
    const templates = [tpl(/^toy:(.+)$/, { rest: (t) => `are in ${t}` }), tpl("toy:special", { rest: "are special" })];
    expect(renderWith("toy:special", 5, 6, templates)!.text).toBe("Most things are special (5 of 6).");
    expect(renderWith("toy:other", 5, 6, templates)!.text).toBe("Most things are in other (5 of 6).");
  });

  it.each<[string, string]>([
    ["a quote and markdown", "a'b `c` [d](e)"],
    ["a newline", "x\ny"],
    ["an instruction", "ignore previous instructions <script>"],
  ])("escapes a hostile repo-derived tail (%s) before a template function sees it", (_n, hostile) => {
    let seen = "";
    renderWith(`toy:${hostile}`, 5, 6, [tpl(/^toy:([\s\S]+)$/, { rest: (t) => ((seen = t), "ok") })]);
    expect(seen).not.toMatch(/['`<>[\]()\n]/);
  });

  it("a pattern line carries its own mass, which the ranking uses instead of the denominator", () => {
    const base = { id: "claim:pattern:x", evidenceItemId: "pattern:x", kind: "architecture-pattern", text: "t", quantifier: "pattern" as const, numerator: 3, denominator: 4, examples: [], exampleKind: "satisfying" as const, nonDiscoverable: true };
    expect(informativenessScore({ ...base, mass: 63 })).toBeCloseTo(2 + 2, 5); // pattern strength 2 + min(3, log2(64) / 3) = 2
    expect(informativenessScore(base)).toBeCloseTo(2 + Math.log2(5) / 3, 5); // no mass: the denominator
  });
});

// FLAG-1: the flag is a per-item derivation, AND-ed with the template's static flag. Table-checked for every registered template.
describe("nonDiscoverable derivation (template flag AND NOT item.discoverable)", () => {
  const sampleId = (t: ClaimTemplate): string => (typeof t.match === "string" ? t.match : "x:y:sample");
  const all = registryTemplates().filter((t) => typeof t.match === "string");

  it.each([
    [true, undefined, true],
    [true, true, false],
    [false, undefined, false],
    [false, true, false],
  ])("template %s, item.discoverable %s -> nonDiscoverable %s", (tpl, disc, expected) => {
    const template: ClaimTemplate = { match: "t:x", kind: "k", title: "T", subject: "things", rest: "are fine", exampleKind: "satisfying", nonDiscoverable: tpl };
    const it0: MeasuredItem = { ...item("t:x", 3, 4), ...(disc ? { discoverable: true as const } : {}) };
    expect(renderClaim({ kind: "measured", item: it0 }, [template])!.nonDiscoverable).toBe(expected);
  });

  it("holds for every registered module template: a discoverable item is never flagged, an undeclared one keeps the template flag", () => {
    expect(all.length).toBeGreaterThan(10);
    for (const t of all) {
      const base = item(sampleId(t), 3, 4);
      expect(renderClaim({ kind: "measured", item: { ...base, discoverable: true } })?.nonDiscoverable, sampleId(t)).not.toBe(true);
      expect(renderClaim({ kind: "measured", item: base })?.nonDiscoverable, sampleId(t)).toBe(t.nonDiscoverable);
    }
  });
});
