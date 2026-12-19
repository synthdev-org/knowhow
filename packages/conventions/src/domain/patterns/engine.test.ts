import { describe, expect, it } from "vitest";

import { evaluatePatterns, patternDispositions, type PatternContext, type PatternSignature } from "./engine.js";
import { atLeast, customSignal, itemSignal, sharePct } from "./signal.js";
import { mk } from "./catalog-fixtures.js";

const sig = (id: string, family: string, item: string, o: { weight?: 1 | 2; required?: boolean; anti?: boolean; min?: number } = {}) =>
  itemSignal({ id, family, item, phrase: `fact ${id}`, weight: o.weight ?? 1, required: o.required ?? false, anti: o.anti ?? false, test: sharePct(o.min ?? 70) });
const pattern = (signals: PatternSignature["signals"], minFamilies = 2, minWeight = 2, extra: Partial<PatternSignature> = {}): PatternSignature => ({ id: "p", label: "P", minFamilies, minWeight, signals, ...extra });
const ctx = (items: ReturnType<typeof mk>[], extra: Partial<PatternContext> = {}): PatternContext => ({ items, isReleased: () => true, ...extra });
const run = (p: PatternSignature, c: PatternContext) => evaluatePatterns([p], c, { enabled: true })[0]!;

describe("the publish rule", () => {
  const A = sig("a", "fa", "item:a", { required: true, weight: 2 });
  const B = sig("b", "fb", "item:b");
  const C = sig("c", "fc", "item:c");
  it.each([
    ["every required signal met, enough families and weight", [mk("item:a", 9, 10), mk("item:b", 9, 10)], undefined],
    ["a required signal is unmet while the others are perfect", [mk("item:a", 1, 10), mk("item:b", 10, 10), mk("item:c", 10, 10)], "required_unmet"],
    ["a required signal's item is absent", [mk("item:b", 10, 10), mk("item:c", 10, 10)], "signal_unmeasured"],
    ["only one family is met", [mk("item:a", 9, 10)], "too_few_families"],
  ] as const)("%s", (_name, items, reason) => {
    const o = run(pattern([A, B, C]), ctx([...items]));
    expect(o.reason).toBe(reason);
    expect(o.status).toBe(reason ? "suppressed" : "published");
  });
  it("counts independence in distinct families, never in met signals (two met signals of one family are one family)", () => {
    const x = sig("x", "same", "item:x");
    const y = sig("y", "same", "item:y");
    expect(run(pattern([x, y], 2, 2), ctx([mk("item:x", 10, 10), mk("item:y", 10, 10)])).reason).toBe("too_few_families");
  });
  it("withholds on too little weight even with enough families", () => {
    const x = sig("x", "f1", "item:x");
    const y = sig("y", "f2", "item:y");
    expect(run(pattern([x, y], 2, 3), ctx([mk("item:x", 10, 10), mk("item:y", 10, 10)])).reason).toBe("too_little_weight");
  });
  it("withholds when an anti-signal is met, and ignores an anti-signal whose item is unmeasured", () => {
    const anti = sig("anti", "fx", "item:anti", { anti: true, min: 50 });
    const base = [mk("item:a", 9, 10), mk("item:b", 9, 10)];
    expect(run(pattern([A, B, anti]), ctx([...base, mk("item:anti", 6, 10)])).reason).toBe("contradicted");
    expect(run(pattern([A, B, anti]), ctx(base)).status).toBe("published");
  });
  it("treats a signal from an unreleased module or a disabled item as unmeasured, so it can never lift a label", () => {
    const items = [mk("item:a", 9, 10), mk("item:b", 9, 10)];
    expect(run(pattern([A, B]), { ...ctx(items), isReleased: (id) => id !== "item:a" }).reason).toBe("signal_unmeasured");
    expect(run(pattern([A, B]), { ...ctx(items), isItemDisabled: (id) => id === "item:a" }).reason).toBe("signal_unmeasured");
  });
  it("evaluates a graph or framework signal from the context, with a bare count when there is no population", () => {
    const g = customSignal({ id: "g", family: "fg", required: true, phrase: "workspace packages", resolve: (l) => (l.graph ? { n: l.graph.packages, itemIds: [] } : undefined), test: atLeast(3) });
    expect(run(pattern([g, B], 2, 2), ctx([mk("item:b", 9, 10)], { packageGraph: { packages: 2, edges: 0, cycles: [] } })).reason).toBe("required_unmet");
    expect(run(pattern([g, B], 2, 2), ctx([mk("item:b", 9, 10)], { packageGraph: { packages: 4, edges: 0, cycles: [] } })).status).toBe("published");
  });
  it("uses an integer share comparison at the threshold (7 of 10 is 70 percent, 69 of 100 is not)", () => {
    const s = sig("s", "f", "item:s", { required: true });
    expect(run(pattern([s], 1, 1), ctx([mk("item:s", 7, 10)])).status).toBe("published");
    expect(run(pattern([s], 1, 1), ctx([mk("item:s", 69, 100)])).reason).toBe("required_unmet");
  });
  it("ignores signals past MAX_PATTERN_SIGNALS", () => {
    const many = Array.from({ length: 20 }, (_v, i) => sig(`s${i}`, `f${i}`, `item:s${i}`));
    const o = run(pattern(many, 1, 1), ctx(many.map((_s, i) => mk(`item:s${i}`, 10, 10))));
    expect(o.signals).toHaveLength(12);
  });
});

describe("kill switches, ordering and determinism", () => {
  const A = sig("a", "fa", "item:a", { required: true });
  const items = [mk("item:a", 9, 10)];
  it("publishes nothing when patterns are disabled, whatever the evidence", () => {
    expect(evaluatePatterns([pattern([A], 1, 1)], ctx(items), { enabled: false })[0]!.reason).toBe("disabled");
  });
  it("withholds a pattern whose pattern:<id> is disabled", () => {
    expect(run(pattern([A], 1, 1), { ...ctx(items), isPatternDisabled: (id) => id === "pattern:p" }).reason).toBe("disabled");
  });
  it("gives the same outcomes whatever the order of items and signatures", () => {
    const p1 = { ...pattern([A], 1, 1), id: "p1" };
    const p2 = { ...pattern([A], 1, 1), id: "p2" };
    const a = evaluatePatterns([p1, p2], ctx([mk("item:a", 9, 10), mk("item:z", 1, 2)]), { enabled: true });
    const b = evaluatePatterns([p2, p1], ctx([mk("item:z", 1, 2), mk("item:a", 9, 10)]), { enabled: true });
    expect(b.map((o) => [o.pattern.id, o.status, o.reason])).toEqual(a.map((o) => [o.pattern.id, o.status, o.reason]));
  });
  it("reports one bounded disposition per pattern for the metric", () => {
    const o = evaluatePatterns([pattern([A], 1, 1), { ...pattern([A], 5, 5), id: "q" }], ctx(items), { enabled: true });
    expect(patternDispositions(o)).toEqual([{ pattern: "p", disposition: "published" }, { pattern: "q", disposition: "too_few_families" }]);
  });
});

describe("subsumption", () => {
  const S1 = sig("s1", "f1", "item:1", { required: true });
  const S2 = sig("s2", "f2", "item:2");
  const S3 = sig("s3", "f3", "item:3");
  const all = [mk("item:1", 9, 10), mk("item:2", 9, 10), mk("item:3", 9, 10)];
  const general = { ...pattern([S1, S2], 2, 2), id: "general" };
  it("hides the general label only when the specific one cites a superset of its signals", () => {
    const specific = { ...pattern([S1, S2, S3], 3, 3), id: "specific", subsumes: ["general"] };
    const o = evaluatePatterns([general, specific], ctx(all), { enabled: true });
    expect(o.find((x) => x.pattern.id === "general")!.reason).toBe("subsumed");
    expect(o.find((x) => x.pattern.id === "specific")!.status).toBe("published");
  });
  it("keeps the general label when the specific one cites other signals (nothing disappears silently)", () => {
    const specific = { ...pattern([S1, S3], 2, 2), id: "specific", subsumes: ["general"] };
    const o = evaluatePatterns([general, specific], ctx(all), { enabled: true });
    expect(o.filter((x) => x.status === "published").map((x) => x.pattern.id)).toEqual(["general", "specific"]);
  });
  it("does not hide anything when the specific label is itself withheld", () => {
    const specific = { ...pattern([S1, S2, S3], 3, 3), id: "specific", subsumes: ["general"] };
    const o = evaluatePatterns([general, specific], ctx(all.slice(0, 2)), { enabled: true });
    expect(o.find((x) => x.pattern.id === "general")!.status).toBe("published");
  });
});
