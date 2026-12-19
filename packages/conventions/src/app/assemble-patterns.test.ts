import { describe, expect, it } from "vitest";

import type { MeasureModule } from "../domain/measure/module.js";
import { FIXTURES } from "../domain/patterns/catalog-fixtures.js";
import { renderProfile } from "../domain/render-profile.js";
import { assembleProfileClaims } from "./assemble-profile-claims.js";

const fixture = FIXTURES.find((f) => f.id === "package-per-module")!;
const evidence = {
  measured: fixture.context.items,
  frameworks: fixture.context.frameworks,
  packageGraph: { packages: 10, edges: 20, cycles: [] },
  packageLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
  layerLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
};
/** No registered modules: every item counts as released, so a test controls exactly what lifts a label. */
const on = { patternsEnabled: true, modules: [] } as const;
const published = (r: ReturnType<typeof assembleProfileClaims>): string[] => r.patternDispositions.filter((d) => d.disposition === "published").map((d) => d.pattern);

describe("pattern wiring in claim assembly", () => {
  it("publishes no label and no section while CONVENTIONS_PATTERNS_ENABLED is off (the default profile is unchanged)", () => {
    const r = assembleProfileClaims(evidence);
    expect(r.patternSection).toBeUndefined();
    expect(new Set(r.patternDispositions.map((d) => d.disposition))).toEqual(new Set(["disabled"]));
  });

  it("publishes the label with its signals once enabled, and renders it in its own section and one summary line", () => {
    const r = assembleProfileClaims(evidence, on);
    expect(published(r)).toEqual(["package-per-module"]);
    const text = r.patternSection!.claims[0]!.text;
    expect(text).toMatch(/^Signals consistent with .+: \d+ of \d+ measured signals met\. Met: /);
    const profile = renderProfile("r", "main", { ...evidence, frameworks: [], stats: { filesConsidered: 1, filesParsed: 1, truncated: false, skipped: [] } }, r.claims, r.patternSection).content;
    expect(profile).toContain("### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]");
    expect(profile).toContain(text);
    expect(profile).toContain("Architecture signals: ");
  });

  it("with the shipped registry (every module experimental) the same evidence publishes nothing, even when patterns are on", () => {
    expect(published(assembleProfileClaims(evidence, { patternsEnabled: true }))).toEqual([]);
  });

  it.each(["pattern:package-per-module", "pattern:*"])("a %s entry in the disabled list withholds the label", (entry) => {
    const r = assembleProfileClaims(evidence, { ...on, disabledItems: [entry] });
    expect(r.patternSection).toBeUndefined();
  });

  it("an item disabled by id is unmeasured, so the label that needs it is withheld", () => {
    const r = assembleProfileClaims(evidence, { ...on, disabledItems: ["monorepo:*"] });
    expect(published(r)).toEqual([]);
  });

  it("an item of a module that is not released can never lift a label (hidden until the gate flips it)", () => {
    const experimental: MeasureModule = {
      id: "monorepo-stub", family: "monorepo", languages: [], status: "experimental", maxItems: 4, measure: () => [],
      templates: [{ match: /^monorepo:.+$/, kind: "monorepo-x", title: "x", subject: "s", rest: "r", exampleKind: "satisfying", nonDiscoverable: true }],
    };
    expect(published(assembleProfileClaims(evidence, { ...on, modules: [experimental] }))).toEqual([]);
    expect(published(assembleProfileClaims(evidence, { ...on, modules: [{ ...experimental, status: "released" }] }))).toEqual(["package-per-module"]);
  });
});
