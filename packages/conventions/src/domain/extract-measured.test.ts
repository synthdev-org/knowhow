import type { CodeFileAnalysis } from "@knowhow/code-analysis";
import { describe, expect, it } from "vitest";

import { checkClaimScope } from "./claim-scope.js";
import type { MeasuredItem, RepoFile } from "./dtos.js";
import { unitOf, unitRootsFrom, workspacePackagesFrom } from "./workspace-packages.js";
import { measureCompositionRoot, measureConfigNamespacing, measureDataOwnership, measureFileConventions, measureInterfacePlacement, measureTestConventions } from "./extract-measured.js";

const f = (path: string, content = "", analysis?: CodeFileAnalysis): RepoFile => ({ path, language: path.endsWith(".sql") ? "sql" : "typescript", content, ...(analysis ? { analysis } : {}) });
const pkg = (name: string): RepoFile => f(`packages/${name}/package.json`, `{"name":"@x/${name}"}`);
const roots = (files: RepoFile[]) => unitRootsFrom(files);
const get = (items: MeasuredItem[], id: string) => items.find((i) => i.id === id);
const unit = (kind: "class" | "interface", name: string, header = "") => ({ content: `${header || `${kind} ${name}`} {}`, symbol: { kind, name, qualifiedName: `r:b:p#${name}`, localCalls: [] } });
const analysis = (units: CodeFileAnalysis["units"], imports: string[] = []): CodeFileAnalysis => ({ units, imports: imports.map((m) => ({ importedName: "x", fromModule: m, usedBy: [] })) });

describe("measureFileConventions", () => {
  // The seen failure: errors.ts exists in 7 of 24 domain directories, so "every domain has errors.ts" is false.
  const domains = Array.from({ length: 24 }, (_, i) => `p${i}`);
  const files = [
    ...domains.map(pkg),
    ...domains.map((n) => f(`packages/${n}/src/domain/model.ts`)),
    ...domains.slice(0, 7).map((n) => f(`packages/${n}/src/domain/errors.ts`)),
  ];

  it("measures errors files per domain directory as 7 of 24 and the checker rejects 'every domain has errors.ts'", () => {
    const items = measureFileConventions(files, roots(files));
    const it_ = get(items, "role:domain:has-errors-file")!;
    expect([it_.numerator, it_.denominator]).toEqual([7, 24]);
    expect(checkClaimScope({ evidenceItemId: it_.id, quantifier: "all", predicate: "holds" }, it_)).toMatchObject({ supported: false, downgradeTo: "some" });
  });

  it("does not report a role present in fewer than 3 package directories", () => {
    const few = [pkg("a"), pkg("b"), f("packages/a/src/domain/x.ts"), f("packages/b/src/domain/y.ts")];
    expect(measureFileConventions(few, roots(few)).filter((i) => i.id.startsWith("role:"))).toEqual([]);
  });

  it("measures package-level conventions: readme, barrel, tests, colocated tests", () => {
    const fs = [pkg("a"), pkg("b"), f("packages/a/README.md"), f("packages/a/src/index.ts"), f("packages/a/src/x.ts"), f("packages/a/src/x.test.ts"), f("packages/b/src/y.ts")];
    const items = measureFileConventions(fs, roots(fs));
    const ratio = (id: string) => [get(items, id)!.numerator, get(items, id)!.denominator];
    expect(ratio("package:has-readme")).toEqual([1, 2]);
    expect(ratio("package:has-barrel")).toEqual([1, 2]);
    expect(ratio("package:has-tests")).toEqual([1, 2]);
    expect(ratio("package:has-colocated-test")).toEqual([1, 2]);
    expect(get(items, "package:has-readme")!.examples).toEqual(["packages/b"]);
  });

  it("is order-independent", () => {
    expect(measureFileConventions([...files].reverse(), roots(files))).toEqual(measureFileConventions(files, roots(files)));
  });
});

describe("measureDataOwnership", () => {
  const files = [
    pkg("a"),
    pkg("b"),
    f("packages/a/migrations/0001.sql", "CREATE TABLE IF NOT EXISTS documents (id int);\nCREATE TABLE links (id int);\n-- CREATE TABLE ghost (id int);"),
    f("packages/b/migrations/0001.sql", "CREATE TABLE runs (id int);"),
    f("packages/b/src/repo.ts", 'const q = "SELECT * FROM documents JOIN runs ON true";'),
    f("packages/a/src/repo.ts", 'const q = "SELECT * FROM documents";'),
    f("packages/b/src/repo.test.ts", 'const q = "SELECT * FROM links";'),
  ];

  it("counts tables per creating package and the tables other packages reference in SQL", () => {
    const items = measureDataOwnership(files, roots(files));
    expect(get(items, "data:tables-created-by-one-package")).toBeUndefined(); // 49 of 49 on a real repo: not informative
    expect(get(items, "data:tables-referenced-by-other-packages")).toMatchObject({ numerator: 1, denominator: 3, examples: ["documents <- packages/b"] });
  });

  it("counts tables another package writes (insert/update/delete), not ones it only reads", () => {
    const w = [...files, f("packages/b/src/w.ts", 'const q = "INSERT INTO links (id) VALUES (1)"; const r = "DELETE FROM runs WHERE true";')];
    // runs is b's own table; links is created by a and inserted into by b.
    expect(get(measureDataOwnership(w, roots(w)), "data:tables-written-only-by-creating-package")).toMatchObject({ numerator: 2, denominator: 3, examples: ["links <- packages/b"] });
    expect(get(measureDataOwnership(files, roots(files)), "data:tables-written-only-by-creating-package")).toMatchObject({ numerator: 3, denominator: 3 });
  });

  it("ignores comments and test files, and yields nothing without SQL", () => {
    expect(measureDataOwnership([pkg("a"), f("packages/a/src/x.ts")], roots(files))).toEqual([]);
  });
});

describe("measureConfigNamespacing", () => {
  const files = [
    pkg("a"),
    pkg("b"),
    f("packages/a/src/c.ts", "const x = process.env.A_HOST; const y = process.env['A_PORT']; const d = process.env.DATABASE_URL;"),
    f("packages/b/src/c.ts", 'const x = process.env.B_KEY; const d = process.env.DATABASE_URL;\n// process.env.IGNORED'),
    f("packages/b/src/c.test.ts", "process.env.TEST_ONLY"),
  ];

  it("counts variables read by one package and those whose prefix only one package uses", () => {
    const items = measureConfigNamespacing(files, roots(files));
    expect(get(items, "env:vars-read-by-one-package")).toMatchObject({ numerator: 3, denominator: 4, examples: ["DATABASE_URL (2 packages)"] });
    expect(get(items, "env:vars-with-package-exclusive-prefix")).toMatchObject({ numerator: 3, denominator: 4 });
  });

  it("reads other ecosystems' literal env calls and yields nothing when no reads exist", () => {
    const go = [{ path: "svc/main.go", language: "go", content: 'os.Getenv("SVC_ADDR")' }];
    expect(get(measureConfigNamespacing(go, new Set(["svc"])), "env:vars-read-by-one-package")).toMatchObject({ numerator: 1, denominator: 1 });
    expect(measureConfigNamespacing([pkg("a")], roots([pkg("a")]))).toEqual([]);
  });
});

describe("interface placement and composition root", () => {
  const files = [
    pkg("a"),
    pkg("app"),
    f("packages/a/src/domain/ports.ts", "", analysis([unit("interface", "Store"), unit("interface", "Clock")])),
    f("packages/a/src/adapters/pg.ts", "", analysis([unit("class", "PgStore", "class PgStore implements Store")])),
    f("packages/a/src/adapters/sys.ts", "", analysis([unit("class", "SysClock", "class SysClock implements Clock")])),
    f("packages/a/src/domain/bad.ts", "const s = new PgStore();", analysis([])),
    f("packages/app/src/main.ts", "const s = new PgStore(); const c = new SysClock();", analysis([])),
    f("packages/app/src/main.test.ts", "new PgStore()", analysis([])),
  ];

  it("measures where interfaces are declared and implemented by directory role", () => {
    const items = measureInterfacePlacement(files, roots(files));
    expect(get(items, "interface:declared-in-role:domain")).toMatchObject({ numerator: 2, denominator: 2 });
    expect(get(items, "interface:implemented-in-role:adapters")).toMatchObject({ numerator: 2, denominator: 2 });
    expect(get(items, "interface:implemented-only-outside-declaring-role")).toMatchObject({ numerator: 2, denominator: 2 });
  });

  it("measures where implementing classes are instantiated (outside own package, top package, by role)", () => {
    const items = measureCompositionRoot(files, roots(files));
    expect(get(items, "compose:instantiations-outside-own-package")).toMatchObject({ numerator: 2, denominator: 3 });
    expect(get(items, "compose:cross-package-instantiations-in-top-package")).toMatchObject({ numerator: 2, denominator: 2, examples: ["packages/app"] });
    expect(get(items, "compose:instantiation-sites-in-role:domain")).toMatchObject({ numerator: 1, denominator: 3 });
    expect(get(items, "compose:instantiation-sites-in-role:.")).toMatchObject({ numerator: 2, denominator: 3 });
  });

  it("yields nothing without declared interfaces or implementers", () => {
    expect(measureInterfacePlacement([pkg("a"), f("packages/a/src/x.ts", "", analysis([]))], new Set(["packages/a"]))).toEqual([]);
    expect(measureCompositionRoot([pkg("a")], new Set(["packages/a"]))).toEqual([]);
  });
});

describe("measureTestConventions", () => {
  const files = [
    f("packages/a/src/x.ts"),
    f("packages/a/src/x.test.ts", "", analysis([], ["vitest", "./x.js", "node:fs"])),
    f("packages/a/src/y.spec.ts", "", analysis([], ["vitest", "@testing-library/react"])),
    f("packages/a/src/__tests__/z.ts", "", analysis([], ["vitest/config"])),
  ];

  it("reports file patterns, colocation and the most-imported modules as separate facts", () => {
    const items = measureTestConventions(files);
    expect(get(items, "test:file-pattern:.test")).toMatchObject({ numerator: 1, denominator: 3 });
    expect(get(items, "test:file-pattern:.spec")).toMatchObject({ numerator: 1, denominator: 3 });
    expect(get(items, "test:colocated-with-source")).toMatchObject({ numerator: 1, denominator: 3 });
    expect(get(items, "test:imports-module:vitest")).toMatchObject({ numerator: 3, denominator: 3 });
  });

  it("yields nothing when there are no tests", () => {
    expect(measureTestConventions([f("a/x.ts")])).toEqual([]);
  });
});

describe("units come from workspace manifests, not directory guesses", () => {
  const manifest = (dir: string, name = dir || "root", extra: Record<string, unknown> = {}): RepoFile => f(dir === "." ? "package.json" : `${dir}/package.json`, JSON.stringify({ name, ...extra }));
  const src = (path: string): RepoFile => f(path, "export const x = 1;");

  it.each([
    ["pnpm-workspace.yaml globs", [f("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - \"packages/**\"\n  - '!packages/skip'\nallowBuilds:\n  - nope\n"), manifest("."), manifest("apps/web"), manifest("packages/a"), manifest("packages/a/inner"), manifest("packages/skip"), manifest("docs")], ["apps/web", "packages/a", "packages/a/inner"]],
    ["package.json workspaces array", [manifest(".", "r", { workspaces: ["libs/*"] }), manifest("libs/x"), manifest("examples/y")], ["libs/x"]],
    ["package.json workspaces.packages object", [manifest(".", "r", { workspaces: { packages: ["libs/*"] } }), manifest("libs/x")], ["libs/x"]],
    ["no globs: nearest manifest, root included", [manifest("."), manifest("examples/y")], [".", "examples/y"]],
    ["globs keep non-npm manifests below the root", [manifest(".", "r", { workspaces: ["libs/*"] }), manifest("libs/x"), f("svc/go.mod", "module x")], ["libs/x", "svc"]],
    ["globs matching nothing fall back to manifests", [manifest(".", "r", { workspaces: ["nothing/*"] }), manifest("libs/x")], [".", "libs/x"]],
  ])("%s", (_name, files, expected) => {
    expect([...unitRootsFrom(files as RepoFile[])].sort()).toEqual(expected);
  });

  it("owns no files outside a unit: stray top-level directories and the aggregate root are not packages", () => {
    const units = unitRootsFrom([manifest(".", "r", { workspaces: ["packages/*"] }), manifest("packages/a")]);
    expect(unitOf("packages/a/src/x.ts", units)).toBe("packages/a");
    expect(unitOf("reports/x.ts", units)).toBeNull();
    expect(unitOf("index.ts", units)).toBeNull();
    expect(unitOf("index.ts", new Set(["."]))).toBe(".");
  });

  it("keeps the repo root and stray directories out of the package:* and role:* denominators", () => {
    const files = [
      manifest(".", "r", { workspaces: ["packages/*"] }),
      ...["a", "b", "c"].flatMap((n) => [manifest(`packages/${n}`), src(`packages/${n}/src/domain/x.ts`), src(`packages/${n}/src/index.ts`)]),
      src("reports/gen.ts"),
      src("laws/law.ts"),
      src("tools/run.ts"),
      src("scripts.ts"),
    ];
    const units = unitRootsFrom(files);
    const items = measureFileConventions(files, units);
    expect(get(items, "package:has-barrel")).toMatchObject({ numerator: 3, denominator: 3 });
    expect(get(items, "role:domain:has-errors-file")).toMatchObject({ numerator: 0, denominator: 3 });
    expect(items.flatMap((i) => i.examples)).not.toContain(".");
  });
});

describe("package-qualified interface and implementer matching", () => {
  const files = [
    pkg("a"),
    pkg("b"),
    pkg("app"),
    f("packages/a/src/domain/ports.ts", "", analysis([unit("interface", "Store")])),
    f("packages/b/src/app/ports.ts", "", analysis([unit("interface", "Store")])),
    f("packages/a/src/adapters/pg.ts", "", analysis([unit("class", "Repo", "class Repo implements Store")])),
    // b's Repo implements nothing declared: a same-named class in another package must not inherit a's implementer status.
    f("packages/b/src/domain/repo.ts", "", analysis([unit("class", "Repo", "class Repo")])),
    f("packages/app/src/main.ts", "const r = new Repo();", { ...analysis([]), imports: [{ importedName: "Repo", fromModule: "@x/a", usedBy: [] }] }),
    f("packages/b/src/domain/use.ts", "const r = new Repo();", analysis([])),
  ];

  it("keeps same-named interfaces in different packages apart and attributes implementers to the right one", () => {
    const items = measureInterfacePlacement(files, roots(files), workspacePackagesFrom(files));
    expect(get(items, "interface:declared-in-role:domain")).toMatchObject({ numerator: 1, denominator: 2 });
    expect(get(items, "interface:implemented-only-outside-declaring-role")).toMatchObject({ numerator: 1, denominator: 1, examples: ["packages/a#Store"] });
  });

  it("attributes `new Repo()` through the import, so b's own same-named class is not a cross-package site", () => {
    const items = measureCompositionRoot(files, roots(files), workspacePackagesFrom(files));
    // app -> a.Repo is cross-package; b's `new Repo()` resolves to b's Repo (not an implementer), so it is not counted at all.
    expect(get(items, "compose:instantiations-outside-own-package")).toMatchObject({ numerator: 1, denominator: 1, examples: ["packages/app/src/main.ts new Repo"] });
  });

  it("does not guess when two packages declare the name and nothing disambiguates it", () => {
    const amb = [
      pkg("a"),
      pkg("b"),
      pkg("c"),
      f("packages/a/src/domain/p.ts", "", analysis([unit("interface", "Store")])),
      f("packages/b/src/domain/p.ts", "", analysis([unit("interface", "Store")])),
      f("packages/c/src/adapters/x.ts", "", analysis([unit("class", "X", "class X implements Store")])),
    ];
    expect(get(measureInterfacePlacement(amb, roots(amb), workspacePackagesFrom(amb)), "interface:implemented-only-outside-declaring-role")).toMatchObject({ numerator: 0, denominator: 0 });
  });
});

describe("unresolved dynamic env reads are reported, not silently undercounted", () => {
  it.each([
    ["process.env[name]", "const v = process.env[name];", 1],
    ["whole-object use", "const e = { ...process.env };", 1],
    ["multi-line destructuring", "const {\n A,\n} = process.env;", 1],
    ["single-line destructuring is a literal read", "const { A, B: b = 'x' } = process.env;", 0],
    ["literal reads are not dynamic", "process.env.A; process.env['B'];", 0],
    ["os.Getenv(var)", "v := os.Getenv(key)", 1],
    ["os.environ.get(var)", "v = os.environ.get(key)", 1],
    ["System.getenv(var) counted once", "String v = System.getenv(key);", 1],
    ["System.getenv('X') is literal", 'String v = System.getenv("X");', 0],
  ])("%s", (_n, code, dynamic) => {
    const files = [f("packages/a/src/c.ts", `${code}\nprocess.env.LITERAL;`), pkg("a")];
    const item = get(measureConfigNamespacing(files, roots(files)), "env:unresolved-dynamic-reads");
    expect(item?.numerator).toBe(dynamic);
  });

  it("counts single-line destructured names as literal variables", () => {
    const files = [f("packages/a/src/c.ts", "const { A_X, A_Y: y } = process.env;"), pkg("a")];
    expect(get(measureConfigNamespacing(files, roots(files)), "env:vars-read-by-one-package")).toMatchObject({ numerator: 2, denominator: 2 });
  });
});

describe("measureDataOwnership: references need real SQL context (judge defect 1)", () => {
  const base = [pkg("a"), pkg("b"), f("packages/a/migrations/0001.sql", "CREATE TABLE page (id int);\nCREATE TABLE runs (id int);")];
  const referenced = (source: string, path = "packages/b/src/x.ts") => {
    const files = [...base, f(path, source)];
    return get(measureDataOwnership(files, roots(files)), "data:tables-referenced-by-other-packages")!.numerator;
  };
  const written = (source: string) => {
    const files = [...base, f("packages/b/src/x.ts", source)];
    return get(measureDataOwnership(files, roots(files)), "data:tables-written-only-by-creating-package")!.numerator;
  };

  it.each<[string, string, number]>([
    ["prose in a string (the seen false positive)", 'const m = "cursor into page N+1";', 0],
    ["prose with from", 'const m = "read from page 3 of the log";', 0],
    ["prose with join", 'const m = "join page and runs together";', 0],
    ["line comment", "// select * from page where x\nconst a = 1;", 0],
    ["block comment", "/* insert into page (id) values (1) */\nconst a = 1;", 0],
    ["prose outside any string", "const a = 1; // update page set x = 1", 0],
    ["a select in a string", 'db.query("select id from page where id = $1");', 1],
    ["a multi-line template select", "db.query(`\n  SELECT id\n  FROM page\n  WHERE x = 1\n`);", 1],
    ["a join with on (runs and page both referenced)", 'q("select 1 from runs r join page p on p.id = r.id")', 2],
    ["an insert", "q('INSERT INTO page (id) VALUES (1)');", 1],
    ["an update with set", 'q("UPDATE page SET x = 1")', 1],
    ["a delete from", 'q("DELETE FROM page")', 1],
    ["a schema-qualified quoted select", 'q(`select * from public."page"`)', 1],
  ])("%s", (_name, source, expected) => {
    expect(referenced(source)).toBe(expected);
  });

  it("reads a .sql file as SQL without needing a string literal, minus its comments", () => {
    expect(referenced("select * from page;", "packages/b/queries/x.sql")).toBe(1);
    expect(referenced("-- select * from page;\nselect 1;", "packages/b/queries/x.sql")).toBe(0);
  });

  it("counts a write only for insert into / update .. set / delete from", () => {
    expect(written('q("INSERT INTO page (id) VALUES (1)")')).toBe(1); // 2 tables, page written by b -> 1 of 2 not written
    expect(written('q("select * from page")')).toBe(2);
    expect(written('const m = "update page counts";')).toBe(2);
  });
});
