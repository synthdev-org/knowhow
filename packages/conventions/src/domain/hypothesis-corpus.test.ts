import { describe, expect, it } from "vitest";

import { analysis, file, syntheticCorpus, syntheticRepo, unit } from "../testing/hypothesis-repo.js";
import { externalName, nameSuffix } from "./hypothesis-corpus.js";

const get = (path: string, corpus = syntheticCorpus()) => corpus.files.find((f) => f.path === path)!;

describe("buildHypothesisCorpus", () => {
  it("classifies each import as local role, builtin, external or other package", () => {
    expect(get("packages/p0/src/app/use-case.ts").imports).toEqual([{ kind: "local", role: "domain" }, { kind: "builtin" }]);
    expect(get("packages/p0/src/adapters/pg-store.ts").imports).toEqual([{ kind: "local", role: "domain" }, { kind: "external", name: "pg" }]);
    const cross = [...syntheticRepo(2), file("packages/p0/src/app/x.ts", "", analysis([], [{ name: "M", from: "@x/p1" }, { name: "N", from: "../../../p1/src/domain/model" }, { name: "Z", from: "./missing" }]))];
    expect(get("packages/p0/src/app/x.ts", syntheticCorpus(cross)).imports).toEqual([{ kind: "package", unit: "packages/p1" }, { kind: "local", role: null }, { kind: "package", unit: "packages/p1" }]); // a relative path to no known file stays local, with no role);
  });

  it("reads re-exports from the text, gives file suffixes, siblings, exports and who imports a file", () => {
    const model = get("packages/p0/src/domain/model.ts");
    expect(model.siblings).toEqual(["test"]);
    expect(model.exports).toEqual(["class", "interface"]);
    expect(model.importedBy).toEqual([
      { unit: "packages/p0", role: "." }, // the barrel's `export * from "./domain/model.js"`
      { unit: "packages/p0", role: "adapters" },
      { unit: "packages/p0", role: "app" },
    ]);
    expect(get("packages/p0/src/index.ts").exports).toEqual(["reexport"]);
    expect(get("packages/p0/src/adapters/pg-store.ts")).toMatchObject({ suffix: "store", exports: ["class"], role: "adapters", unit: "packages/p0", counts: true });
  });

  it("resolves the provenance of a base type from the import that names it", () => {
    expect(get("packages/p0/src/adapters/pg-store.ts").classes).toEqual([{ name: "PgStore", bases: [{ type: "implements", provenance: "same-package" }] }]);
    const files = [
      ...syntheticRepo(2),
      file("packages/p0/src/adapters/a.ts", "", analysis([unit("class", "A", "class A extends Base"), unit("class", "B", "class B extends Mystery"), unit("class", "C", "class C extends Other implements Port")], [{ name: "Base", from: "@x/p1" }, { name: "Other", from: "lodash" }])),
    ];
    const classes = get("packages/p0/src/adapters/a.ts", syntheticCorpus(files)).classes;
    expect(classes).toEqual([
      { name: "A", bases: [{ type: "extends", provenance: "other-package" }] },
      { name: "B", bases: [{ type: "extends", provenance: null }] },
      { name: "C", bases: [{ type: "implements", provenance: null }, { type: "extends", provenance: "external" }] },
    ]);
  });

  it("does not count test, generated, declaration or non-TypeScript files as units, but keeps tests for sibling facts", () => {
    const files = [
      ...syntheticRepo(1),
      file("packages/p0/dist/x.js", "", analysis([]), "javascript"),
      file("packages/p0/src/types.d.ts", "", analysis([])),
      file("packages/p0/src/service.py", "", analysis([]), "python"),
    ];
    const c = syntheticCorpus(files);
    expect(get("packages/p0/dist/x.js", c).counts).toBe(false);
    expect(get("packages/p0/src/types.d.ts", c).counts).toBe(false);
    expect(get("packages/p0/src/domain/model.test.ts", c).counts).toBe(false);
    expect(c.files.some((f) => f.path.endsWith(".py"))).toBe(false);
  });

  it("is order-independent", () => {
    expect(syntheticCorpus([...syntheticRepo()].reverse())).toEqual(syntheticCorpus());
  });
});

describe("externalName / nameSuffix", () => {
  it.each([
    ["lodash/fp", "lodash"],
    ["@nestjs/common/decorators", "@nestjs/common"],
    ["pg", "pg"],
  ])("externalName(%s) = %s", (spec, name) => expect(externalName(spec)).toBe(name));
  it.each([
    ["a/pg-order-store.ts", "store"],
    ["a/OrderStore.ts", "store"],
    ["a/user.adapter.ts", "adapter"],
    ["a/errors.ts", null],
    ["a/x-1.ts", null],
    ["a/foo-IMPORTANTSTUFFTHATISVERYLONGINDEED.ts", null],
  ])("nameSuffix(%s) = %s", (p, s) => expect(nameSuffix(p)).toBe(s));
});
