import { describe, expect, it } from "vitest";

import type { MeasuredItem } from "../domain/dtos.js";
import type { MeasureModule } from "../domain/measure/module.js";
import { testContext } from "../domain/measure/test-context.js";
import type { StructuredLog } from "../domain/ports.js";
import { combineGroups, isDisabledItem, ItemTally, orderModules, runMeasureModules, toGroup } from "./run-measure-modules.js";

const it1 = (id: string, n = 1, d = 2): MeasuredItem => ({ id, label: id, numerator: n, denominator: d, examples: [] });
const many = (prefix: string, count: number): MeasuredItem[] => Array.from({ length: count }, (_, i) => it1(`${prefix}:${String(i).padStart(4, "0")}`));
const mod = (id: string, over: Partial<MeasureModule> = {}): MeasureModule => ({ id, family: id, languages: [], status: "released", maxItems: 50, measure: () => [], templates: [], ...over });
const ctx = testContext([{ path: "packages/a/src/x.ts", language: "typescript", content: "x" }]);

function run(modules: MeasureModule[], over: { includeExperimental?: boolean; disabledItems?: string[] } = {}) {
  const events: { name: string; fields: Record<string, unknown> }[] = [];
  const log: StructuredLog = { event: (name, fields) => void events.push({ name, fields }) };
  const tally = new ItemTally();
  const groups = runMeasureModules({ modules, ctx, includeExperimental: over.includeExperimental ?? false, disabledItems: over.disabledItems ?? [], log, scope: { repo: "r", branch: "b" }, tally });
  return { groups, events, tally };
}
const counted = (tally: ItemTally): Record<string, number> => {
  const out: Record<string, number> = {};
  tally.flush({ count: (_n, labels, v = 1) => void (out[`${labels!.family}/${labels!.disposition}`] = v) });
  return out;
};

describe("isDisabledItem (the kill switch's matching)", () => {
  it.each<[string, string[], boolean]>([
    ["env:vars-read-by-one-package", ["env:vars-read-by-one-package"], true],
    ["env:vars-read-by-one-package", ["env:vars-read"], false], // exact means exact
    ["env:vars-read-by-one-package", ["env:*"], true],
    ["env:vars-read-by-one-package", ["envx:*"], false],
    ["pattern:hexagonal", ["pattern:*"], true],
    ["test:file-pattern:.test", ["interface:*", "test:file-pattern:.test"], true],
    ["test:file-pattern:.test", [], false],
  ])("%s against %j is %s", (id, patterns, expected) => {
    expect(isDisabledItem(id, patterns)).toBe(expected);
  });
});

describe("toGroup", () => {
  it("drops disabled and invalid items, keeps the rest sorted by id, and cuts to the quota", () => {
    const tally = new ItemTally();
    const raw = [it1("b:2"), it1("a:1"), it1("c:3"), it1("d:4"), { ...it1("bad:5"), numerator: 9 }, { id: "", label: "x", numerator: 0, denominator: 1, examples: [] }, null, { ...it1("zero:6"), numerator: 0, denominator: 0 }];
    const g = toGroup("m", raw, 2, ["d:*"], tally);
    expect(g.items.map((i) => i.id)).toEqual(["a:1", "b:2"]);
    expect(counted(tally)).toEqual({ "m/disabled": 1, "m/invalid": 3, "m/over_quota": 1 }); // "0 of 0" is silently not an item, as it always was
  });

  it.each<[string, Partial<MeasuredItem>]>([
    ["a fractional numerator", { numerator: 0.5 }],
    ["a negative numerator", { numerator: -1 }],
    ["a numerator above the denominator", { numerator: 3, denominator: 2 }],
    ["a non-finite denominator", { denominator: Number.POSITIVE_INFINITY }],
    ["a NaN count", { numerator: Number.NaN }],
    ["an over-long id", { id: "x".repeat(301) }],
  ])("rejects an item with %s", (_n, patch) => {
    expect(toGroup("m", [{ ...it1("ok:1"), ...patch }], 5, [], new ItemTally()).items).toEqual([]);
  });

  it("keeps the module's discoverable mark, and drops any other value of it (only `true` is a mark)", () => {
    const g = toGroup("m", [{ ...it1("m:a"), discoverable: true }, { ...it1("m:b"), discoverable: false as never }, it1("m:c")], 10, [], new ItemTally());
    expect(g.items.map((i) => [i.id, i.discoverable])).toEqual([["m:a", true], ["m:b", undefined], ["m:c", undefined]]);
  });

  it("caps examples at five strings", () => {
    const g = toGroup("m", [{ ...it1("a:1"), examples: ["1", "2", "3", "4", "5", "6", 7 as never] }], 5, [], new ItemTally());
    expect(g.items[0]!.examples).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("per-module quotas (the cut is per module, never one id-sorted slice)", () => {
  it("a late-sorting module survives an early one overflowing, whatever order the modules are given in", () => {
    const early = mod("a-early", { measure: () => many("a", 400), maxItems: 50 });
    const late = mod("z-late", { measure: () => [it1("z:only")] });
    const forward = run([early, late]).groups;
    const backward = run([late, early]).groups;
    expect(forward).toEqual(backward);
    expect(forward.find((g) => g.id === "a-early")!.items).toHaveLength(50);
    expect(forward.find((g) => g.id === "z-late")!.items.map((i) => i.id)).toEqual(["z:only"]);
  });

  it("a module's own maxItems may only lower the shared per-module cap", () => {
    const g = run([mod("m", { measure: () => many("m", 200), maxItems: 1000 }), mod("n", { measure: () => many("n", 200), maxItems: 3 })]).groups;
    expect(g.map((x) => [x.id, x.items.length])).toEqual([["m", 50], ["n", 3]]);
  });
});

describe("combineGroups", () => {
  it("keeps the first group's copy of a duplicated id, trims the largest group's last ids first when over the global bound, and sorts by id", () => {
    const tally = new ItemTally();
    const out = combineGroups(
      [
        { id: "legacy-x", items: [it1("a:1"), it1("a:2"), it1("a:3"), it1("a:4")] },
        { id: "mod-b", items: [it1("a:1", 2, 2), it1("b:1")] },
        { id: "mod-c", items: [it1("c:1")] },
      ],
      5,
      tally,
    );
    expect(out.map((i) => i.id)).toEqual(["a:1", "a:2", "a:3", "b:1", "c:1"]);
    expect(out.find((i) => i.id === "a:1")).toMatchObject({ numerator: 1 });
    expect(counted(tally)).toMatchObject({ "mod-b/duplicate": 1, "legacy-x/over_quota": 1 });
  });

  it("is independent of the module order within the same ids", () => {
    const g = [{ id: "m1", items: many("m1", 6) }, { id: "m2", items: many("m2", 6) }, { id: "m3", items: many("m3", 2) }];
    expect(combineGroups([...g].reverse(), 8, new ItemTally()).map((i) => i.id)).toEqual(combineGroups(g, 8, new ItemTally()).map((i) => i.id));
  });
});

describe("runMeasureModules", () => {
  it("hides experimental modules unless evaluation asks, without logging them", () => {
    const m = mod("exp", { status: "experimental", measure: () => [it1("e:1")] });
    expect(run([m]).groups).toEqual([]);
    expect(run([m]).events).toEqual([]);
    expect(run([m], { includeExperimental: true }).groups.map((g) => g.id)).toEqual(["exp"]);
  });

  it("removes disabled items before the quota, so a disabled id never takes a quota slot", () => {
    const { groups } = run([mod("m", { measure: () => [it1("env:a"), it1("env:b"), it1("keep:c")], maxItems: 2 })], { disabledItems: ["env:*"] });
    expect(groups[0]!.items.map((i) => i.id)).toEqual(["keep:c"]);
  });

  it("isolates a module that throws, returns garbage, returns 10,000 items or an invalid item: the others still run and nothing escapes", () => {
    const hostile = [
      mod("boom", { measure: () => { throw new Error("secret file content"); } }),
      mod("garbage", { measure: () => ({ not: "an array" }) as never }),
      mod("flood", { measure: () => many("f", 10_000) }),
      mod("liar", { measure: () => [{ ...it1("l:1"), numerator: 5, denominator: 2 }] }),
      mod("fine", { measure: () => [it1("ok:1")] }),
    ];
    const { groups, events, tally } = run(hostile);
    expect(groups.map((g) => [g.id, g.items.length])).toEqual([["fine", 1], ["flood", 50], ["liar", 0]]);
    expect(events.filter((e) => e.name === "conventions.module_failed").map((e) => e.fields.module)).toEqual(["boom", "garbage"]);
    expect(JSON.stringify(events)).not.toContain("secret file content"); // the class name only, a message could carry content
    expect(counted(tally)).toMatchObject({ "boom/module_failed": 1, "garbage/module_failed": 1, "liar/invalid": 1, "flood/over_quota": 9_950 });
  });

  it("logs one timing line per module run, never content", () => {
    const { events } = run([mod("m", { measure: () => [it1("a:1")] })]);
    expect(events).toEqual([{ name: "conventions.measure_module", fields: { repo: "r", branch: "b", module: "m", outcome: "ok", seconds: expect.any(Number), items: 1 } }]);
  });

  it("skips a module whose languages are absent from the repository and logs no_input", () => {
    const { groups, events } = run([mod("go-only", { languages: ["go"], measure: () => { throw new Error("must not run"); } })]);
    expect(groups).toEqual([]);
    expect(events[0]).toMatchObject({ name: "conventions.measure_module", fields: { module: "go-only", outcome: "no_input" } });
  });

  it("runs a module after the modules it needs and hands it their items; a missing need means no_input", () => {
    const seen: string[][] = [];
    const base = mod("base", { measure: () => [it1("b:1")] });
    const derived = mod("aaa-derived", { needs: ["base"], measure: (c) => { seen.push((c.earlier.get("base") ?? []).map((i) => i.id)); return [it1("d:1")]; } });
    expect(run([derived, base]).groups.map((g) => g.id)).toEqual(["base", "aaa-derived"]);
    expect(seen).toEqual([["b:1"]]);
    const orphan = run([mod("orphan", { needs: ["nobody"], measure: () => [it1("o:1")] })]);
    expect(orphan.groups).toEqual([]);
    expect(orphan.events.map((e) => e.name)).toEqual(["conventions.module_failed"]);
  });

  it("a released module that needs a hidden experimental one gets no_input, not a crash", () => {
    const { groups, events } = run([mod("base", { status: "experimental" }), mod("derived", { needs: ["base"], measure: () => [it1("d:1")] })]);
    expect(groups).toEqual([]);
    expect(events).toEqual([{ name: "conventions.measure_module", fields: { repo: "r", branch: "b", module: "derived", outcome: "no_input", seconds: 0, items: 0 } }]);
  });
});

describe("orderModules", () => {
  it("orders by needs then id, independent of input order, and reports a cycle as unorderable", () => {
    const a = mod("a", { needs: ["c"] });
    const b = mod("b");
    const c = mod("c");
    const d = mod("d", { needs: ["e"] });
    const e = mod("e", { needs: ["d"] });
    const out = orderModules([e, d, c, b, a]);
    expect(out.ordered.map((m) => m.id)).toEqual(["b", "c", "a"]);
    expect(out.unorderable.map((m) => m.id)).toEqual(["d", "e"]);
    expect(orderModules([a, b, c, d, e])).toEqual(out);
  });
});
