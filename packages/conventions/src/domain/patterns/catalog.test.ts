import { describe, expect, it } from "vitest";

import { MAX_PATTERN_SIGNALS } from "../caps.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { claimSubjectsFrom } from "../render-claim.js";
import { rolesModule } from "../measure/roles.js";
import { PATTERN_CATALOG } from "./catalog/index.js";
import { broken, FIXTURES, mk, withReleased } from "./catalog-fixtures.js";
import { evaluatePatterns } from "./engine.js";

const byId = (id: string) => PATTERN_CATALOG.find((p) => p.id === id)!;
const outcomeOf = (ctx: ReturnType<typeof withReleased>, id: string) => evaluatePatterns(PATTERN_CATALOG, ctx, { enabled: true }).find((o) => o.pattern.id === id)!;

describe("pattern catalog structure", () => {
  it("has one fixture for every pattern and no stray fixture", () => {
    expect(FIXTURES.map((f) => f.id).sort()).toEqual(PATTERN_CATALOG.map((p) => p.id));
  });
  it("keeps every signature within MAX_PATTERN_SIGNALS and gives each signal a fixed, repository-free phrase", () => {
    for (const p of PATTERN_CATALOG) {
      expect(p.signals.length, p.id).toBeLessThanOrEqual(MAX_PATTERN_SIGNALS);
      for (const s of p.signals) expect(s.note ?? "x", `${p.id}/${s.id} note`).toMatch(/^[a-z0-9][a-z0-9 ,'-]*$/);
      for (const s of p.signals) expect(s.phrase, `${p.id}/${s.id}`).toMatch(/^[A-Za-z][A-Za-z0-9 ,'-]*[a-z0-9]$/);
    }
  });
  it("uses one id per distinct signal (a shared signal is the same object, never a clone with a new threshold)", () => {
    const seen = new Map<string, unknown>();
    for (const p of PATTERN_CATALOG) for (const s of p.signals) {
      if (seen.has(s.id)) expect(seen.get(s.id), s.id).toBe(s);
      seen.set(s.id, s);
    }
  });
  it("refers only to patterns that exist in subsumes and contradicts, and demands at least minFamilies families in its signals", () => {
    const ids = new Set(PATTERN_CATALOG.map((p) => p.id));
    for (const p of PATTERN_CATALOG) {
      for (const r of [...(p.subsumes ?? []), ...(p.contradicts ?? [])]) expect(ids.has(r), `${p.id} -> ${r}`).toBe(true);
      expect(new Set(p.signals.filter((s) => !s.anti).map((s) => s.family)).size, p.id).toBeGreaterThanOrEqual(p.minFamilies);
      expect(p.signals.filter((s) => !s.anti).reduce((n, s) => n + s.weight, 0), p.id).toBeGreaterThanOrEqual(p.minWeight);
    }
  });
});

describe("each pattern", () => {
  it.each(FIXTURES.map((f) => [f.id, f] as const))("%s publishes on its synthetic positive fixture", (_id, f) => {
    const o = outcomeOf(withReleased(f.context), f.id);
    expect(o.reason).toBeUndefined();
    expect(o.status).toBe("published");
  });
  it.each(FIXTURES.map((f) => [f.id, f] as const))("%s is withheld with the recorded reason once its required signal fails", (_id, f) => {
    const o = outcomeOf(broken(f), f.id);
    expect(o.status).toBe("suppressed");
    expect(o.reason).toBe(f.reason);
  });
  it.each(FIXTURES.map((f) => [f.id, f] as const))("%s is not published when every item comes from an unreleased module", (_id, f) => {
    expect(outcomeOf(withReleased(f.context, () => false), f.id).status).toBe("suppressed");
  });
  it("publishes nothing from an empty repository", () => {
    expect(evaluatePatterns(PATTERN_CATALOG, withReleased({ items: [] }), { enabled: true }).filter((o) => o.status === "published")).toEqual([]);
  });
});

describe("subsumption and contradiction between catalog patterns", () => {
  const layeredItems = [mk("roles:packages-with-inner-and-outer-roles", 8, 10), mk("roles:packages-sharing-modal-layer-set", 8, 10)];
  const hex = FIXTURES.find((f) => f.id === "hexagonal")!.context.items;
  const clean = FIXTURES.find((f) => f.id === "clean-onion")!.context.items;

  it("clean-onion hides hexagonal (it cites every hexagonal signal) but not layered (it does not cite the layered signals)", () => {
    const outcomes = evaluatePatterns(PATTERN_CATALOG, withReleased({ items: [...clean, ...layeredItems] }), { enabled: true });
    const status = Object.fromEntries(outcomes.map((o) => [o.pattern.id, o.status === "published" ? "published" : o.reason]));
    expect(status["clean-onion"]).toBe("published");
    expect(status["hexagonal"]).toBe("subsumed");
    expect(status["layered"]).toBe("published");
  });
  it("hexagonal does not hide layered, because it cites no layered-only signal, so nothing disappears silently", () => {
    const outcomes = evaluatePatterns(PATTERN_CATALOG, withReleased({ items: [...hex, ...layeredItems] }), { enabled: true });
    expect(outcomes.filter((o) => o.status === "published").map((o) => o.pattern.id)).toEqual(["hexagonal", "layered"]);
  });
  it("withholds both modular-monolith and multi-deployable when both would publish", () => {
    const mm = FIXTURES.find((f) => f.id === "modular-monolith")!.context;
    const items = [...mm.items.filter((i) => i.id !== "infra:deployable-dirs"), mk("infra:deployable-dirs", 3, 10)]; // 3: not "4 or more" (no anti), not "at most 1"
    const o = evaluatePatterns(PATTERN_CATALOG, withReleased({ ...mm, items, frameworks: [{ kind: "container" }, { kind: "orchestrator" }] }), { enabled: true });
    expect(o.filter((x) => x.status === "published").map((x) => x.pattern.id)).not.toContain("modular-monolith");
    expect(o.find((x) => x.pattern.id === "modular-monolith")!.reason).toBe("contradicted");
    expect(o.find((x) => x.pattern.id === "multi-deployable")!.reason).toBe("contradicted");
  });
  it("a contradicting item (4 or more deployable units) withholds modular-monolith even with every other signal met", () => {
    const mm = FIXTURES.find((f) => f.id === "modular-monolith")!.context;
    const items = mm.items.map((i) => (i.id === "infra:deployable-dirs" ? mk(i.id, 5, 10) : i));
    expect(outcomeOf(withReleased({ ...mm, items }), "modular-monolith").reason).toBe("contradicted");
  });
});

describe("vacuity and kill switches reach the label through the items", () => {
  const layered = FIXTURES.find((f) => f.id === "layered")!.context;
  it("a direction item suppressed as small_unanimous (3 of 3) makes the required inward signal unmeasured, so the label disappears", () => {
    const measured = [...layered.items.filter((i) => i.id !== "layer:edges-pointing-inward"), mk("layer:edges-pointing-inward", 3, 3)];
    const emptyGraph = { packages: 5, edges: 0, cycles: [] };
    const { kept, suppressed } = suppressVacuousItems(claimSubjectsFrom({ measured, packageGraph: emptyGraph, packageLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] }, layerLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] } }), { packages: 5, templates: rolesModule.templates });
    expect(suppressed.map((s) => s.reason)).toContain("small_unanimous");
    const items = kept.flatMap((s) => (s.kind === "measured" ? [s.item] : []));
    const o = outcomeOf(withReleased({ items }), "layered");
    expect(o.status).toBe("suppressed");
    expect(o.reason).toBe("signal_unmeasured");
  });
  it("a disabled item is unmeasured", () => {
    const o = outcomeOf({ ...withReleased(layered), isItemDisabled: (id) => id.startsWith("layer:") }, "layered");
    expect(o.reason).toBe("signal_unmeasured");
  });
  it("a pattern id in the disabled list (or pattern:*) withholds that label only, and CONVENTIONS_PATTERNS_ENABLED=false withholds all", () => {
    const ctx = withReleased(layered);
    const off = (id: string) => (ctx2: typeof ctx) => evaluatePatterns(PATTERN_CATALOG, { ...ctx2, isPatternDisabled: (x) => x === id || id === "pattern:*" }, { enabled: true }).find((o) => o.pattern.id === "layered")!;
    expect(off("pattern:layered")(ctx).reason).toBe("disabled");
    expect(off("pattern:*")(ctx).reason).toBe("disabled");
    expect(off("pattern:hexagonal")(ctx).status).toBe("published");
    expect(evaluatePatterns(PATTERN_CATALOG, ctx, { enabled: false }).every((o) => o.status === "suppressed" && o.reason === "disabled")).toBe(true);
  });
  it("the strongest share among several class-reference items is the one cited (greatest M, ties by id)", () => {
    const ctx = withReleased({ items: [mk("deps:role-files-without-external-imports:core", 3, 4), mk("deps:role-files-without-external-imports:domain", 20, 24)] });
    const o = outcomeOf(ctx, "hexagonal");
    expect(o.signals.find((s) => s.signal.id === "purity.inner-role-files")!.resolution!.itemIds).toEqual(["deps:role-files-without-external-imports:domain"]);
    expect(byId("hexagonal").signals.length).toBeGreaterThan(0);
  });
});

// P5 (agent-assessed 2026-12-19; owner may overrule): the five cross-package relation items drop files no package owns, so the fixed
// phrase states the measured scope instead of reading as repo-wide.
describe("cross-package signal phrases state their scope", () => {
  const ids = ["data.written-by-creator", "config.vars-one-package", "boundary.never-deep", "compose.cross-package-top", "shape.three-implementers", "breadth.multiple-implementers", "wiring.outside-own-package"];
  const signals = new Map(PATTERN_CATALOG.flatMap((p) => p.signals.map((s) => [s.id, s] as const)));
  it.each(ids)("%s", (id) => {
    expect(signals.get(id)?.phrase).toContain("counted over source files inside workspace packages");
  });
});
