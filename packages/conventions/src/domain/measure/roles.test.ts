import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { rolesModule } from "./roles.js";
import { testContext } from "./test-context.js";

const file = (path: string, content = "export const x = 1;\n", parsed = true): RepoFile => ({ path, language: "typescript", content, ...(parsed ? { analysis: { imports: [], units: [], symbols: [] } as unknown as RepoFile["analysis"] } : {}) });
const manifest = (pkg: string): RepoFile => ({ path: `${pkg}/package.json`, language: "json", content: `{"name":"@x/${pkg.split("/").pop()}"}` });
/** A package named `p<i>` holding one source file in each given role directory. */
const pkg = (i: number, roles: string[]): RepoFile[] => [manifest(`packages/p${i}`), ...roles.map((r) => file(`packages/p${i}/src/${r}/a.ts`))];
const run = (files: RepoFile[], layerEdges: { fromPath: string; toPath: string }[] = []) => rolesModule.measure(testContext(files, { layerEdges }));
const get = (items: ReturnType<typeof run>, id: string) => items.find((i) => i.id === id);
const nm = (i?: { numerator: number; denominator: number }) => (i ? [i.numerator, i.denominator] : undefined);

describe("roles module: packages-with-role", () => {
  const files = [...pkg(1, ["domain", "adapters"]), ...pkg(2, ["domain", "adapters"]), ...pkg(3, ["domain", "web"]), ...pkg(4, ["utils"]), file("packages/p4/src/domain/z.test.ts")];
  it.each([
    ["a vocabulary role in >= 3 packages counts N of all source packages", "roles:packages-with-role:domain", [3, 4]],
    ["a role in fewer than 3 packages gives no item", "roles:packages-with-role:adapters", undefined],
    ["a non-vocabulary role gives no item", "roles:packages-with-role:utils", undefined],
  ])("%s", (_n, id, want) => expect(nm(get(run(files), id))).toEqual(want));

  it("a test file in a role directory does not make the package have the role", () => expect(nm(get(run(files), "roles:packages-with-role:domain"))).toEqual([3, 4]));
});

describe("roles module: inner and outer roles", () => {
  it("counts packages with both an inner and an outer role and lists the others as exceptions", () => {
    const i = get(run([...pkg(1, ["domain", "adapters"]), ...pkg(2, ["core", "http"]), ...pkg(3, ["domain"]), ...pkg(4, ["web"])]), "roles:packages-with-inner-and-outer-roles")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([2, 4, ["packages/p3", "packages/p4"]]);
  });
  it("is 0 of M when no package has both (still an item: a flat repo)", () => expect(nm(get(run([...pkg(1, ["utils"]), ...pkg(2, ["lib2"])]), "roles:packages-with-inner-and-outer-roles"))).toEqual([0, 2]));
});

describe("roles module: modal layer set", () => {
  it("uses the most common exact set among packages with >= 2 vocabulary roles; a single-role package is outside M", () => {
    const i = get(run([...pkg(1, ["domain", "adapters"]), ...pkg(2, ["adapters", "domain"]), ...pkg(3, ["domain", "web"]), ...pkg(4, ["domain"])]), "roles:packages-sharing-modal-layer-set")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([2, 3, ["packages/p3"]]);
  });
  it("breaks a tie lexicographically on the set", () => {
    const i = get(run([...pkg(1, ["domain", "web"]), ...pkg(2, ["adapters", "domain"])]), "roles:packages-sharing-modal-layer-set")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([1, 2, ["packages/p1"]]);
  });
  it("gives no item when no package has two vocabulary roles", () => expect(get(run(pkg(1, ["domain"])), "roles:packages-sharing-modal-layer-set")).toBeUndefined());
});

describe("roles module: MVC files-in-role", () => {
  const files = [manifest("app1"), file("app1/models/a.ts"), file("app1/models/b.ts"), file("app1/views/v.ts"), file("app1/src/controllers/c.ts"), file("app1/misc/m.ts"), file("app1/models/a.test.ts")];
  it("counts non-test source files in each MVC role directory over all owned source files", () => {
    const items = run(files);
    expect([nm(get(items, "roles:files-in-role:models")), nm(get(items, "roles:files-in-role:views")), nm(get(items, "roles:files-in-role:controllers"))]).toEqual([[2, 5], [1, 5], [1, 5]]);
    expect(get(items, "roles:files-in-role:presenters")).toBeUndefined();
  });
});

describe("roles module: layer:edges-pointing-inward", () => {
  const pkgFiles = [manifest("a"), file("a/domain/d.ts"), file("a/adapters/x.ts"), file("a/app/u.ts"), file("a/misc/m.ts")];
  const edges = (spec: [string, string, number][]) => spec.flatMap(([from, to, n]) => Array.from({ length: n }, (_, k) => ({ fromPath: `a/${from}/f${k}.ts`, toPath: `a/${to}/g${k}.ts` })));
  it("counts edges from a higher rank to a lower rank, listing outward pairs as exceptions", () => {
    const i = get(run(pkgFiles, edges([["adapters", "domain", 4], ["app", "domain", 2], ["domain", "adapters", 1]])), "layer:edges-pointing-inward")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([6, 7, ["domain->adapters (1)"]]);
  });
  it.each([
    ["fewer than 5 ranked edges (tiny sample) gives no item", edges([["adapters", "domain", 4]])],
    ["unranked layers are excluded from M", edges([["misc", "domain", 9], ["adapters", "domain", 2]])],
    ["same-rank pairs are excluded from M", edges([["adapters", "web", 9], ["adapters", "domain", 2]])],
  ])("%s", (_n, e) => expect(get(run([...pkgFiles, file("a/web/w.ts")], e), "layer:edges-pointing-inward")).toBeUndefined());
});

describe("roles module: robustness", () => {
  const base = [...pkg(1, ["domain", "adapters"]), ...pkg(2, ["domain", "adapters"]), ...pkg(3, ["domain", "adapters"]), file("packages/p1/src/models/m.ts")];
  it("is order-independent", () => expect(run([...base].reverse())).toEqual(run(base)));
  it("survives an adversarial long line and a hostile file name", () => {
    const hostile = [...base, file("packages/p1/src/domain/" + "x".repeat(5000) + "'`<script>.ts", "a".repeat(2_000_000)), file("packages/p1/src/domain/y.ts", "x".repeat(100_000))];
    expect(() => run(hostile)).not.toThrow();
  });
  it("never puts repo text in an id: ids only use the fixed vocabulary", () => {
    for (const i of run([...base, ...pkg(4, ["'; DROP--"])])) expect(i.id).toMatch(/^(roles:[a-z-]+(:[a-z-]+)?|layer:[a-z-]+)$/);
  });
  it("a parse-failed file still counts by name: roles are names-only, so parse state does not change M", () => {
    const failed = base.map((f) => (f.path.endsWith(".ts") ? { ...f, analysis: undefined } : f));
    expect(run(failed)).toEqual(run(base));
  });
  it("brute-force oracle: packages-with-role equals a direct recount", () => {
    const files = [...pkg(1, ["domain"]), ...pkg(2, ["domain", "api"]), ...pkg(3, ["domain"]), ...pkg(4, ["api", "ui"])];
    const want = new Set(files.filter((f) => /\/domain\//.test(f.path)).map((f) => f.path.split("/")[1]));
    expect(nm(get(run(files), "roles:packages-with-role:domain"))).toEqual([want.size, 4]);
  });
});

describe("roles module: templates", () => {
  it("every emitted item id has a template, and a role tail is captured", () => {
    const items = run([...pkg(1, ["domain", "adapters"]), ...pkg(2, ["domain", "adapters"]), ...pkg(3, ["domain", "adapters"]), file("packages/p1/src/models/m.ts")]);
    for (const i of items) expect(findTemplate(rolesModule.templates, i.id)).toBeDefined();
    const hit = findTemplate(rolesModule.templates, "roles:packages-with-role:use-cases")!;
    expect([hit.tail, typeof hit.template.rest === "function" ? hit.template.rest(hit.tail) : ""]).toEqual(["use-cases", "have a 'use-cases' directory"]);
  });
});

describe("roles:packages-sharing-modal-layer-set states its depth (W10)", () => {
  it("counts only top-level layer directories, and the unit text says so", () => {
    // A nested adapters/http directory is not a second layer: p1 has the top-level set {adapters} plus {domain}, p2 the same.
    const nested = [...pkg(1, ["domain", "adapters"]), file("packages/p1/src/adapters/http/h.ts"), ...pkg(2, ["domain", "adapters"]), ...pkg(3, ["domain", "web"])];
    expect(get(run(nested), "roles:packages-sharing-modal-layer-set")).toMatchObject({ numerator: 2, denominator: 3 });
    const tpl = findTemplate(rolesModule.templates, "roles:packages-sharing-modal-layer-set")!.template;
    expect([String(tpl.subject), String(tpl.rest)]).toEqual([expect.stringContaining("top-level layer-named directories"), expect.stringContaining("top-level layer-named directories")]);
    expect(String(tpl.subject)).toContain("nested ones such as adapters/http are not counted");
  });
});
