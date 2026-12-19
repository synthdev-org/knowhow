import { describe, expect, it } from "vitest";

import { analysis, file, syntheticCorpus, syntheticRepo, unit } from "../testing/hypothesis-repo.js";
import { evaluateHypothesis } from "./evaluate-hypothesis.js";
import type { Hypothesis, HypothesisPredicate, HypothesisScope } from "./hypothesis.js";

const corpus = syntheticCorpus();
const run = (scope: HypothesisScope, predicate: HypothesisPredicate, c = corpus) => {
  const e = evaluateHypothesis({ scope, predicate, polarity: "holds" }, c);
  return { n: e.n, m: e.m, restN: e.restN, restM: e.restM };
};
const pg = { t: "external", name: "pg" } as const;
const domain = { t: "role", name: "domain" } as const;

describe("evaluateHypothesis (the synthetic repo has 6 packages x 4 source files: barrel, domain, app, adapters)", () => {
  it.each<[string, HypothesisScope, HypothesisPredicate, [number, number]]>([
    ["adapters import pg", { kind: "files-in-role", role: "adapters" }, { op: "imports-any-of", targets: [pg] }, [6, 6]],
    ["domain imports express (one violation)", { kind: "files-in-role", role: "domain" }, { op: "imports-any-of", targets: [{ t: "external", name: "express" }] }, [1, 6]],
    ["app imports the domain role", { kind: "files-in-role", role: "app" }, { op: "imports-any-of", targets: [domain] }, [6, 6]],
    ["adapters import only pg and the domain", { kind: "files-in-role", role: "adapters" }, { op: "imports-only", targets: [pg, domain] }, [6, 6]],
    ["adapters import only pg (the domain import breaks it)", { kind: "files-in-role", role: "adapters" }, { op: "imports-only", targets: [pg] }, [0, 6]],
    ["adapters import a third-party module", { kind: "files-in-role", role: "adapters" }, { op: "imports-external" }, [6, 6]],
    ["domain exports only classes (it also exports an interface)", { kind: "files-in-role", role: "domain" }, { op: "exports-only", kind: "class" }, [0, 6]],
    ["adapters declare a class", { kind: "files-in-role", role: "adapters" }, { op: "declares-symbol-kind", kind: "class" }, [6, 6]],
    ["domain files have a .test sibling", { kind: "files-in-role", role: "domain" }, { op: "has-sibling-file", suffix: "test" }, [6, 6]],
    ["domain files are imported by app", { kind: "files-in-role", role: "domain" }, { op: "is-imported-by-role", role: "app" }, [6, 6]],
    ["domain files are imported only from the barrel, app and adapters", { kind: "files-in-role", role: "domain" }, { op: "is-imported-only-from", roles: [".", "app", "adapters"] }, [6, 6]],
    ["domain files are imported only from app", { kind: "files-in-role", role: "domain" }, { op: "is-imported-only-from", roles: ["app"] }, [0, 6]],
    ["classes in adapters implement a same-package interface", { kind: "classes-in-role", role: "adapters" }, { op: "implements-interface-from", from: "same-package" }, [6, 6]],
    ["classes in adapters extend nothing from outside", { kind: "classes-in-role", role: "adapters" }, { op: "extends-type-from", from: "external" }, [0, 6]],
    ["files named like *-store import pg", { kind: "files-matching-stem-suffix", stem: "store" }, { op: "imports-any-of", targets: [pg] }, [6, 6]],
    ["packages import a third-party module", { kind: "packages" }, { op: "imports-external" }, [6, 6]],
  ])("%s", (_name, scope, predicate, expected) => {
    const r = run(scope, predicate);
    expect([r.n, r.m]).toEqual(expected);
  });

  it("counts the rest of the repository separately (the contrast gate's other half)", () => {
    expect(run({ kind: "files-in-role", role: "adapters" }, { op: "imports-any-of", targets: [pg] })).toMatchObject({ restN: 0, restM: 18 });
    expect(run({ kind: "files-in-role", role: "app" }, { op: "imports-any-of", targets: [domain] })).toMatchObject({ restN: 12, restM: 18 }); // the barrel and the adapters import the domain too
  });

  it("keeps a unit whose answer cannot be decided out of M (a file with no imports for imports-only; a base type of unknown origin)", () => {
    expect(run({ kind: "files-in-role", role: "domain" }, { op: "imports-only", targets: [pg] })).toMatchObject({ n: 0, m: 1 }); // only p5's domain file has an import
    const files = [...syntheticRepo(1), file("packages/p0/src/adapters/a.ts", "", analysis([unit("class", "A", "class A extends Mystery")]))];
    expect(run({ kind: "classes-in-role", role: "adapters" }, { op: "extends-type-from", from: "external" }, syntheticCorpus(files))).toMatchObject({ n: 0, m: 1 }); // PgStore only; A is undecidable
  });

  it("narrows a scope to packages that have a role, and an absent role empties it", () => {
    const files = [...syntheticRepo(6), file("packages/lone/package.json", '{"name":"@x/lone"}', undefined, "json"), ...["a", "b", "c"].map((n) => file(`packages/lone/src/adapters/${n}.ts`, "", analysis([unit("class", n)], [{ name: "P", from: "pg" }])))];
    const c = syntheticCorpus(files);
    expect(run({ kind: "files-in-role", role: "adapters", narrowRole: "domain" }, { op: "imports-any-of", targets: [pg] }, c)).toMatchObject({ n: 6, m: 6, restN: 3, restM: 3 + 18 });
    expect(run({ kind: "files-in-role", role: "adapters", narrowRole: "nope" }, { op: "imports-any-of", targets: [pg] }, c)).toMatchObject({ m: 0 });
    expect(run({ kind: "packages", narrowRole: "domain" }, { op: "imports-external" }, c)).toMatchObject({ n: 6, m: 6, restN: 1, restM: 1 });
  });

  it("ignores test files, generated files and files of other languages as units", () => {
    const files = [
      ...syntheticRepo(6),
      file("packages/p0/src/adapters/x.test.ts", "", analysis([unit("class", "T")], [{ name: "P", from: "pg" }])),
      file("packages/p0/src/adapters/dist/y.ts", "", analysis([unit("class", "Y")], [{ name: "P", from: "pg" }])),
      file("packages/p0/src/adapters/z.py", "", analysis([unit("class", "Z")], [{ name: "P", from: "pg" }]), "python"),
    ];
    expect(run({ kind: "files-in-role", role: "adapters" }, { op: "imports-any-of", targets: [pg] }, syntheticCorpus(files))).toMatchObject({ n: 6, m: 6 });
  });

  it("does not treat node: or bare built-in modules as third-party imports", () => {
    expect(run({ kind: "files-in-role", role: "app" }, { op: "imports-external" })).toMatchObject({ n: 0, m: 6 });
  });

  it("is order-independent", () => {
    const s: HypothesisScope = { kind: "files-in-role", role: "adapters" };
    const p: HypothesisPredicate = { op: "imports-any-of", targets: [pg] };
    expect(run(s, p, syntheticCorpus([...syntheticRepo()].reverse()))).toEqual(run(s, p));
  });
});

// Independent oracle: recount straight from the RepoFile analyses with no corpus, for every role x third-party module.
describe("evaluateHypothesis agrees with a brute-force recount", () => {
  const files = [
    ...syntheticRepo(7),
    ...["a", "b", "c", "d"].map((n, i) => file(`packages/p1/src/domain/extra${n}.ts`, "", analysis([unit("class", n)], i % 2 === 0 ? [{ name: "x", from: "lodash/fp" }, { name: "y", from: "pg" }] : []))),
  ];
  const c = syntheticCorpus(files);
  const roleOf = (p: string) => p.split("/src/")[1]!.split("/").slice(0, -1)[0] ?? ".";
  const sources = files.filter((f) => f.path.includes("/src/") && f.path.endsWith(".ts") && !f.path.endsWith(".test.ts"));
  const imports = (f: (typeof files)[number]) => new Set((f.analysis?.imports ?? []).map((i) => (i.fromModule.startsWith("@") ? i.fromModule : i.fromModule.split("/")[0]!)));
  for (const role of ["domain", "app", "adapters", "."]) {
    for (const mod of ["pg", "express", "lodash", "nothing"]) {
      it(`${role} imports ${mod}`, () => {
        const inRole = sources.filter((f) => roleOf(f.path) === role);
        const rest = sources.filter((f) => roleOf(f.path) !== role);
        const got = evaluateHypothesis({ scope: { kind: "files-in-role", role }, predicate: { op: "imports-any-of", targets: [{ t: "external", name: mod }] }, polarity: "holds" }, c);
        expect([got.n, got.m, got.restN, got.restM]).toEqual([inRole.filter((f) => imports(f).has(mod)).length, inRole.length, rest.filter((f) => imports(f).has(mod)).length, rest.length]);
      });
    }
  }
});

describe("hypothesis type", () => {
  it("is plain data", () => {
    const h: Hypothesis = { scope: { kind: "packages" }, predicate: { op: "imports-external" }, polarity: "holds" };
    expect(JSON.parse(JSON.stringify(h))).toEqual(h);
  });
});
