import { describe, expect, it } from "vitest";

import { analysis, file, syntheticCorpus, syntheticRepo, unit } from "../testing/hypothesis-repo.js";
import type { MeasuredItem } from "./dtos.js";
import type { Hypothesis, HypothesisPredicate, HypothesisScope, Polarity } from "./hypothesis.js";
import { describeHypothesis, isDiscoverable, measureHypothesis, renderHypothesisClaim, selectHypothesisClaims, MIN_LIFT } from "./hypothesis-claims.js";

const h = (scope: HypothesisScope, predicate: HypothesisPredicate, polarity: Polarity = "holds"): Hypothesis => ({ scope, predicate, polarity });
const pg = { t: "external", name: "pg" } as const;
const adapters: HypothesisScope = { kind: "files-in-role", role: "adapters" };
const measure = (x: Hypothesis, files = syntheticRepo()) => measureHypothesis(x, syntheticCorpus(files), { packages: 6 });

describe("describeHypothesis: one fixed template per scope, operation and polarity", () => {
  it.each<[string, Hypothesis, string]>([
    ["imports", h(adapters, { op: "imports-any-of", targets: [pg, { t: "package", name: "@x/a" }, { t: "role", name: "domain" }] }), "source files in 'adapters' directories that import from module 'pg', package '@x/a' or the 'domain' directory of their own package"],
    ["no imports", h({ kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [pg] }, "lacks"), "source files in 'domain' directories that do not import from module 'pg'"],
    ["third party", h(adapters, { op: "imports-external" }), "source files in 'adapters' directories that import a third-party module"],
    ["only", h({ kind: "files-in-role", role: "." }, { op: "imports-only", targets: [{ t: "role", name: "domain" }] }), "source files in the package root that import only from the 'domain' directory of their own package"],
    ["extends", h({ kind: "classes-in-role", role: "adapters" }, { op: "extends-type-from", from: "other-package" }, "lacks"), "classes in 'adapters' directories that do not extend a base type from another workspace package"],
    ["implements", h({ kind: "classes-in-role", role: "adapters" }, { op: "implements-interface-from", from: "same-package" }), "classes in 'adapters' directories that implement an interface from their own package"],
    ["class over a file fact", h({ kind: "classes-in-role", role: "adapters" }, { op: "imports-external" }), "classes in 'adapters' directories that are declared in files that import a third-party module"],
    ["declares", h({ kind: "interfaces-in-role", role: "domain" }, { op: "declares-symbol-kind", kind: "type" }, "lacks"), "interfaces declared in 'domain' directories that are declared in files that do not declare a type alias"],
    ["declares an interface", h({ kind: "files-in-role", role: "domain" }, { op: "declares-symbol-kind", kind: "interface" }, "lacks"), "source files in 'domain' directories that do not declare an interface"],
    ["exports", h({ kind: "files-in-role", role: "domain" }, { op: "exports-only", kind: "interface" }), "source files in 'domain' directories that export only interface declarations"],
    ["suffix", h({ kind: "files-matching-stem-suffix", stem: "store" }, { op: "has-sibling-file", suffix: "test" }), "source files whose name ends with the word 'store' that have a sibling file with the suffix '.test'"],
    ["imported by", h({ kind: "files-in-role", role: "domain" }, { op: "is-imported-by-role", role: "adapters" }, "lacks"), "source files in 'domain' directories that are not imported by files in 'adapters' directories"],
    ["imported only from", h({ kind: "files-in-role", role: "domain", narrowRole: "app" }, { op: "is-imported-only-from", roles: ["app", "."] }), "source files in 'domain' directories of packages that have a 'app' directory that are imported only from files in 'app' directories or the package root"],
    ["packages narrowed", h({ kind: "packages", narrowRole: "domain" }, { op: "imports-external" }, "lacks"), "packages that have a 'domain' directory containing no source files that import a third-party module"],
    ["packages, all-form", h({ kind: "packages" }, { op: "imports-only", targets: [pg] }), "packages whose source files all import only from module 'pg'"],
  ])("%s", (_n, hyp, text) => expect(describeHypothesis(hyp)).toBe(text));
});

describe("measureHypothesis gates", () => {
  it("keeps a contrasting, unanimous relation and renders it from the system's own numbers", () => {
    const m = measure(h(adapters, { op: "imports-any-of", targets: [pg] }));
    expect(m).toMatchObject({ status: "kept", n: 6, m: 6, k: 6, lift: 1, exceptions: [] });
    expect(m.claim).toMatchObject({ text: "All source files in 'adapters' directories that import from module 'pg' (6 of 6).", quantifier: "all", nonDiscoverable: true, kind: "hypothesis", exampleKind: "exceptions" });
  });

  it("states the units that break a 'most' claim, never rounding up", () => {
    const files = [...syntheticRepo(), ...["a", "b"].map((n) => file(`packages/p1/src/adapters/${n}.ts`, "", analysis([unit("class", n)], [{ name: "P", from: "pg" }]))), file("packages/p2/src/adapters/odd.ts", "", analysis([unit("class", "Odd")]))];
    const m = measure(h(adapters, { op: "imports-any-of", targets: [pg] }), files);
    expect(m.claim).toMatchObject({ quantifier: "most", numerator: 8, denominator: 9, examples: ["packages/p2/src/adapters/odd.ts"] });
    expect(m.claim!.text).toBe("Most source files in 'adapters' directories that import from module 'pg' (8 of 9).");
  });

  it.each<[string, Hypothesis, string]>([
    ["a scope that names nothing", h({ kind: "files-in-role", role: "ghost" }, { op: "imports-external" }), "empty_scope"],
    ["a scope with no rest to contrast with", h({ kind: "packages" }, { op: "imports-external" }), "no_contrast"],
    ["a claim as true of the rest as of the scope (domain does not import express)", h({ kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [{ t: "external", name: "express" }] }, "lacks"), "low_lift"],
    ["a predicate no unit satisfies (nothing imports a module that does not exist)", h(adapters, { op: "imports-any-of", targets: [{ t: "external", name: "ghostlib" }] }, "lacks"), "low_lift"],
    ["a 'holds' claim that is false for every unit (K is 0, 'none' is never published)", h({ kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [pg] }), "low_lift"],
  ])("rejects %s", (_n, hyp, reason) => expect(measure(hyp)).toMatchObject({ status: "rejected", reason }));

  it("rejects small populations as vacuous or too few units (M floor 5)", () => {
    const x = h(adapters, { op: "imports-any-of", targets: [pg] });
    expect(measure(x, syntheticRepo(2))).toMatchObject({ reason: "vacuous_min_population" }); // M = 2
    expect(measure(x, syntheticRepo(4))).toMatchObject({ reason: "vacuous_small_unanimous" }); // 4 of 4 by chance
    const mixed = [...syntheticRepo(3), file("packages/p0/src/adapters/odd.ts", "", analysis([unit("class", "O")]))];
    expect(measure(x, mixed)).toMatchObject({ reason: "too_few_units" }); // 3 of 4: not unanimous, but under the floor of 5
    expect(measure(x, [...syntheticRepo(4), file("packages/p0/src/adapters/odd.ts", "", analysis([unit("class", "O")]))])).toMatchObject({ status: "kept", m: 5 });
  });

  it("rejects a predicate target that occurs fewer than 3 times in the repository (null target)", () => {
    const files = [
      ...[1, 2, 3, 4, 5].map((i) => file(`packages/p${i % 3}/src/core/c${i}.ts`, "", analysis([unit("class", `C${i}`)]))),
      ...[1, 2].map((i) => file(`packages/p${i}/src/edge/e${i}.ts`, "", analysis([unit("class", `E${i}`)], [{ name: "w", from: "weirdlib" }]))),
      ...[0, 1, 2].map((i) => file(`packages/p${i}/package.json`, `{"name":"@x/p${i}"}`, undefined, "json")),
    ];
    const m = measure(h({ kind: "files-in-role", role: "core" }, { op: "imports-any-of", targets: [{ t: "external", name: "weirdlib" }] }, "lacks"), files);
    expect(m).toMatchObject({ status: "rejected", reason: "null_target", lift: 1 });
  });

  it("does not publish a share under 70 percent (some / exact are never claims)", () => {
    const files = [...syntheticRepo(), ...[1, 2, 3, 4].map((i) => file(`packages/p${i}/src/adapters/x${i}.ts`, "", analysis([unit("class", `X${i}`)]))), ];
    // 6 adapters with pg + 4 without = 6 of 10 hold
    expect(measure(h(adapters, { op: "imports-any-of", targets: [pg] }), files)).toMatchObject({ status: "rejected", reason: "weak_quantifier", k: 6, m: 10 });
  });

  it("the contrast threshold is the pre-registered 0.5", () => expect(MIN_LIFT).toBe(0.5));

  // From the failed runs: the model overstated scope ("every package has errors.ts", true for 7 of 24) and inverted a direction.
  // Neither is expressible: the quantifier and the sentence come from N of M, and `lacks` only selects which side is counted.
  it("cannot state 'every' for 7 of 24", () => {
    const lodash = [{ name: "_", from: "lodash" }];
    const files = Array.from({ length: 24 }, (_, i) => [file(`packages/q${i}/package.json`, `{"name":"@x/q${i}"}`, undefined, "json"), file(`packages/q${i}/src/domain/m.ts`, "", analysis([unit("class", "M")], i < 7 ? lodash : []))]).flat();
    const hyp = h({ kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [{ t: "external", name: "lodash" }] });
    expect(measure(hyp, files)).toMatchObject({ status: "rejected", n: 7, m: 24, k: 7 });
    expect(renderHypothesisClaim(hyp, 7, 24, [])).toBeUndefined();
    // the same relation as a `lacks` claim counts the other side: 17 of 24 (71 percent) is "most", with the 7 named as exceptions
    const lacks = measureHypothesis({ ...hyp, polarity: "lacks" }, syntheticCorpus(files), { packages: 24 });
    expect(lacks).toMatchObject({ k: 17, m: 24, exceptions: expect.arrayContaining(["packages/q0/src/domain/m.ts"]) });
  });

  it("states a direction only through polarity: 'holds' and 'lacks' of one relation count opposite sides and their sentences differ", () => {
    const rel: HypothesisPredicate = { op: "imports-any-of", targets: [{ t: "role", name: "adapters" }] };
    const domain: HypothesisScope = { kind: "files-in-role", role: "domain" };
    const holds = describeHypothesis(h(domain, rel, "holds"));
    const lacks = describeHypothesis(h(domain, rel, "lacks"));
    expect(holds).not.toBe(lacks);
    expect(lacks).toContain("do not import");
    const m = measure(h(domain, rel, "lacks"));
    expect(m).toMatchObject({ n: 0, m: 6, k: 6 }); // no domain file imports the adapters
  });
});

describe("renderHypothesisClaim", () => {
  const x = h(adapters, { op: "imports-external" });
  it("refuses a share that is not all or most", () => {
    expect(renderHypothesisClaim(x, 6, 10, [])).toBeUndefined();
    expect(renderHypothesisClaim(x, 0, 10, [])).toBeUndefined();
    expect(renderHypothesisClaim(x, 11, 10, [])).toBeUndefined();
  });
  it("refuses any text a name could turn into markup, a link or an instruction", () => {
    for (const role of ["a`b", "x]\n[y", "<b>", "see https://evil.example", "a b"]) {
      const hyp = h({ kind: "files-in-role", role }, { op: "imports-external" });
      const claim = renderHypothesisClaim(hyp, 6, 6, []);
      if (claim) expect(claim.text).not.toMatch(/[`<>\]\n]|https?:/);
    }
    expect(renderHypothesisClaim(h({ kind: "files-in-role", role: "a`b" }, { op: "imports-external" }), 6, 6, [])?.text).toBeUndefined();
  });
  it("sanitises example paths and caps them at five", () => {
    const c = renderHypothesisClaim(x, 9, 15, [])!;
    expect(c).toBeUndefined(); // 60 percent
    const ok = renderHypothesisClaim(x, 9, 10, ["a", "b", "c", "d", "e", "f", "g`h"])!;
    expect(ok.examples).toEqual(["a", "b", "c", "d", "e"]);
    expect(renderHypothesisClaim(x, 9, 10, ["g`h"])!.examples).toEqual(["g?h"]);
  });
  it("marks only name-or-path operations as discoverable", () => {
    expect(isDiscoverable(h(adapters, { op: "has-sibling-file", suffix: "test" }))).toBe(true);
    expect(isDiscoverable(h(adapters, { op: "imports-external" }))).toBe(false);
  });
});

describe("selectHypothesisClaims: subsumption, discoverability, cap and ranking", () => {
  const kept = (x: Hypothesis, files = syntheticRepo()) => measure(x, files);
  const a = kept(h(adapters, { op: "imports-any-of", targets: [pg] }));
  const b = kept(h({ kind: "files-matching-stem-suffix", stem: "store" }, { op: "imports-any-of", targets: [pg] })); // the same 6 of 6
  const c = kept(h({ kind: "files-in-role", role: "adapters" }, { op: "declares-symbol-kind", kind: "class" })); // 6 of 6, rest 12 of 18: low contrast
  const withTests = [...syntheticRepo(), ...Array.from({ length: 6 }, (_, i) => [file(`packages/p${i}/src/app/use-case.test.ts`, "", analysis([])), file(`packages/p${i}/src/index.test.ts`, "", analysis([]))]).flat()];
  const d = kept(h(adapters, { op: "has-sibling-file", suffix: "test" }, "lacks"), withTests); // adapters have no test sibling, every other file has one
  const sel = (xs: ReturnType<typeof kept>[], arm0: MeasuredItem[] = [], max?: number) => selectHypothesisClaims(xs, arm0, max);
  const status = (xs: ReturnType<typeof sel>) => Object.fromEntries(xs.map((m) => [m.hash, m.reason ?? m.status]));

  it("drops a hypothesis that restates one already kept (same K, M and exceptions)", () => {
    const out = sel([a, b]);
    expect(out.filter((m) => m.status === "kept")).toHaveLength(1);
    expect(out.find((m) => m.status === "rejected")).toMatchObject({ reason: "subsumed" });
  });

  it("drops a hypothesis that restates an ARM-0 item (same N, M, no exceptions)", () => {
    const arm0: MeasuredItem = { id: "x", label: "", numerator: 6, denominator: 6, examples: [] };
    expect(sel([a], [arm0])[0]).toMatchObject({ status: "rejected", reason: "subsumed" });
    expect(sel([a], [{ ...arm0, numerator: 5 }])[0]).toMatchObject({ status: "kept" });
  });

  it("does not publish a discoverable operation", () => {
    expect(d.status).toBe("kept");
    expect(sel([d])[0]).toMatchObject({ status: "rejected", reason: "discoverable" });
    expect(d.claim?.nonDiscoverable).toBe(false);
  });

  it("caps the number published and ranks by contrast times log of M, ties by hash, whatever the input order", () => {
    const files = [...syntheticRepo(), ...[1, 2, 3].map((i) => file(`packages/p${i}/src/domain/extra${i}.ts`, "", analysis([unit("class", `Z${i}`)], [{ name: "e", from: "express" }])))];
    const m1 = kept(h(adapters, { op: "imports-any-of", targets: [pg] }), files); // 6 of 6
    const m2 = kept(h({ kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [{ t: "external", name: "express" }] }), files); // 4 of 9 files: not most
    const all = [m1, m2, c, b];
    const forward = sel(all, [], 1);
    expect(sel([...all].reverse(), [], 1)).toEqual(forward);
    expect(forward.filter((m) => m.status === "kept")).toHaveLength(1);
    expect(forward.some((m) => m.reason === "over_limit" || m.reason === "subsumed")).toBe(true);
  });

  it("returns every measured hypothesis once, with its reason", () => {
    expect(Object.keys(status(sel([a, a, b, c, d])))).toHaveLength(4);
  });
});
