import { describe, expect, it } from "vitest";

import type { MeasuredItem, RepoFile } from "../dtos.js";
import { renderClaim } from "../render-claim.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { featureSlicesModule as mod } from "./feature-slices.js";
import { testContext } from "./test-context.js";

const f = (path: string, content = ""): RepoFile => ({ path, language: "typescript", content, analysis: { units: [], imports: [] } });
const imp = (...specs: string[]): string => specs.map((s) => `import x from "${s}";`).join("\n");
const run = (files: RepoFile[]): MeasuredItem[] => mod.measure(testContext(files));
const nm = (files: RepoFile[], id: string): [number, number] | undefined => {
  const i = run(files).find((x) => x.id === id);
  return i ? [i.numerator, i.denominator] : undefined;
};

describe("feature roots", () => {
  it.each([
    ["three child directories under src/features", ["src/features/a/x.ts", "src/features/b/x.ts", "src/features/c/x.ts"], true],
    ["two child directories are not a root", ["src/features/a/x.ts", "src/features/b/x.ts"], false],
    ["a directory not in the vocabulary", ["src/things/a/x.ts", "src/things/b/x.ts", "src/things/c/x.ts"], false],
    ["a root deeper than depth 3", ["a/b/c/features/a/x.ts", "a/b/c/features/b/x.ts", "a/b/c/features/c/x.ts"], false],
    ["children holding only tests are not features", ["src/features/a/x.test.ts", "src/features/b/x.test.ts", "src/features/c/x.test.ts"], false],
    ["a Python repo gives nothing", ["src/modules/a/x.py", "src/modules/b/x.py", "src/modules/c/x.py"], false],
  ])("%s", (_n, paths, hit) => {
    expect(run(paths.map((p) => f(p))).length > 0).toBe(hit);
  });

  it("lets the outer root win over a root nested in one of its features", () => {
    const files = ["a", "b", "c"].flatMap((n) => [`src/features/${n}/x.ts`, `src/features/a/modules/${n}/y.ts`]);
    expect(nm(files.map((p) => f(p)), "slice:features-with-own-tests")).toEqual([0, 3]);
  });
});

describe("slice:features-with-own-layers and own-tests", () => {
  const files = [
    f("src/features/a/domain/x.ts"), f("src/features/a/ui/y.ts"), f("src/features/a/a.test.ts"),
    f("src/features/b/b.service.ts"), f("src/features/b/b.controller.ts"),
    f("src/features/c/only.ts"), f("src/features/c/domain/x.ts"), // one layer dir only
    f("src/features/d/d.service.ts"), f("src/features/d/d.service.spec.ts"),
  ];
  it("counts two layer directories or two role-suffixed kinds, not one", () => {
    expect(nm(files, "slice:features-with-own-layers")).toEqual([2, 4]);
    expect(run(files).find((i) => i.id === "slice:features-with-own-layers")?.examples).toEqual(["src/features/c", "src/features/d"]);
  });
  it("counts features with a test file", () => {
    expect(nm(files, "slice:features-with-own-tests")).toEqual([2, 4]);
  });
  it("does not treat a nested test-support file as source defining a feature", () => {
    expect(nm([...files, f("src/features/e/test-support.ts")], "slice:features-with-own-tests")).toEqual([2, 4]);
  });
});

describe("import items", () => {
  const files = [
    f("src/features/a/index.ts"), f("src/features/a/impl.ts"),
    f("src/features/b/index.ts", imp("../a/index.js")), // via index
    f("src/features/b/other.ts", imp("../a")), // directory -> index
    f("src/features/c/index.ts", imp("../a/impl.js", "../b/other", "@scope/pkg", "./local")), // deep, deep, external, same feature
    f("src/features/a/back.ts", imp("../c/index")), // a -> c
  ];
  it("counts edges to the other feature's index file, resolving .js, directories and extensionless paths", () => {
    expect(nm(files, "slice:cross-feature-imports-via-feature-index")).toEqual([3, 5]);
  });
  it("counts one-way pairs (a<->c is two-way)", () => {
    expect(nm(files, "slice:feature-pairs-with-one-way-imports")).toEqual([2, 3]);
    const more = [...files, f("src/features/d/index.ts", imp("../a")), f("src/features/a/z.ts", imp("../d"))];
    expect(nm(more, "slice:feature-pairs-with-one-way-imports")).toEqual([2, 4]);
  });
  it("gives no pair item under 3 pairs", () => {
    const two = [f("src/features/a/i.ts", imp("../b")), f("src/features/b/i.ts"), f("src/features/c/i.ts", imp("../b"))];
    expect(nm(two, "slice:feature-pairs-with-one-way-imports")).toBeUndefined();
  });
  it("excludes a parse-failed file from the edges instead of counting a non-match", () => {
    const bad: RepoFile = { path: "src/features/b/broken.ts", language: "typescript", content: imp("../a/impl") };
    expect(nm([...files, bad], "slice:cross-feature-imports-via-feature-index")).toEqual([3, 5]);
  });
  it("reads side-effect and re-export specifiers from text", () => {
    const g = [...files, f("src/features/b/side.ts", `import "../a/impl";`), f("src/features/b/re.ts", `export * from "../a/index";`)];
    expect(nm(g, "slice:cross-feature-imports-via-feature-index")).toEqual([4, 7]);
  });
  it("gives no import item when no sibling imports another", () => {
    expect(run(files.slice(0, 2).concat(["b", "c"].map((n) => f(`src/features/${n}/x.ts`)))).map((i) => i.id)).not.toContain("slice:cross-feature-imports-via-feature-index");
  });
});

describe("robustness", () => {
  const base = ["a", "b", "c", "d", "e"].flatMap((n) => [f(`src/features/${n}/index.ts`, imp("../a/index", "../b/index")), f(`src/features/${n}/m.test.ts`)]);
  it("is order independent", () => {
    expect(run([...base].reverse())).toEqual(run(base));
  });
  it("survives an adversarial long line and a hostile directory name", () => {
    const hostile = [...base, f("src/features/x\"; DROP/index.ts", `import "${"../".repeat(5000)}a";`), f("src/features/e/long.ts", `${"a".repeat(100_000)}`)];
    expect(() => run(hostile)).not.toThrow();
    const ex = run(hostile).flatMap((i) => i.examples).join(" ");
    expect(typeof ex).toBe("string");
  });
  it("matches a brute-force recount on a small fixture", () => {
    const names = ["a", "b", "c", "d"];
    const files = names.flatMap((n, i) => [f(`modules/${n}/index.ts`, imp(...names.filter((_, j) => j !== i && (i + j) % 2 === 0).map((m) => `../${m}/index`))), f(`modules/${n}/${n}.test.ts`)]);
    let brute = 0;
    names.forEach((_, i) => names.forEach((_, j) => { if (i !== j && (i + j) % 2 === 0) brute++; }));
    expect(nm(files, "slice:cross-feature-imports-via-feature-index")).toEqual([brute, brute]);
    expect(nm(files, "slice:features-with-own-tests")).toEqual([4, 4]);
  });
  it("renders every item through its template", () => {
    for (const i of run(base)) {
      const c = renderClaim({ kind: "measured", item: i }, mod.templates);
      expect(c?.text).toMatch(/feature/);
    }
  });
  it("a 3-of-3 unanimous feature item is suppressed as small_unanimous", () => {
    const three = ["a", "b", "c"].map((n) => f(`src/features/${n}/m.test.ts`)).concat(["a", "b", "c"].map((n) => f(`src/features/${n}/x.ts`)));
    const items = run(three);
    const { suppressed } = suppressVacuousItems(items.map((item) => ({ kind: "measured" as const, item })), { packages: 5, templates: mod.templates });
    expect(suppressed.map((s) => s.reason)).toContain("small_unanimous");
  });
});
