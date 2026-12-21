import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { constructorParams, implementersModule, paramTypeName } from "./implementers.js";
import { findTemplate } from "./module.js";
import { suppressVacuousItems } from "../suppress-vacuous-items.js";
import { testContext } from "./test-context.js";

const manifest = (pkg: string): RepoFile => ({ path: `${pkg}/package.json`, language: "json", content: `{"name":"@x/${pkg.split("/").pop()}"}` });
interface Decl { kind: "class" | "interface"; name: string; header?: string; body?: string }
const iface = (name: string): Decl => ({ kind: "interface", name });
const cls = (name: string, header = "", body = ""): Decl => ({ kind: "class", name, header, body });
/** A parsed TS file; `imports` is `[importedName, fromModule]`. */
const ts = (path: string, decls: Decl[], imports: [string, string][] = [], parsed = true): RepoFile => ({
  path,
  language: "typescript",
  content: "x",
  ...(parsed
    ? {
        analysis: {
          imports: imports.map(([importedName, fromModule]) => ({ importedName, fromModule, usedBy: [] })),
          units: decls.map((d) => ({
            content: d.kind === "interface" ? `export interface ${d.name} {}` : `export class ${d.name} ${d.header ?? ""} {\n${d.body ?? ""}\n}`,
            symbol: { kind: d.kind, name: d.name, qualifiedName: `${path}#${d.name}`, localCalls: [] },
          })),
        },
      }
    : {}),
});
const run = (files: RepoFile[]) => implementersModule.measure(testContext(files));
const get = (items: ReturnType<typeof run>, id: string) => items.find((i) => i.id === id);
const nm = (i?: { numerator: number; denominator: number }) => (i ? [i.numerator, i.denominator] : undefined);
const A = "packages/a/src";

describe("constructorParams / paramTypeName", () => {
  it.each<[string, string, string | null]>([
    ["plain", "class A { constructor(private readonly repo: Repo, x: number) {} }", "private readonly repo: Repo, x: number"],
    ["overload signature then implementation", "class A { constructor(a: string);\n constructor(a: string, b?: Repo) {} }", "a: string, b?: Repo"],
    ["no constructor", "class A { run() {} }", null],
    ["unbalanced", "class A { constructor(a: (x ", null],
    ["this.constructor call is not a declaration", "class A { f() { this.constructor(1) {} } }", null],
    ["a commented constructor is ignored", "class A {\n// constructor(x: Repo) {}\n}", null],
    ["over the 2,000 char cap", `class A { constructor(${"a".repeat(2_500)}) {} }`, null],
  ])("%s", (_n, text, want) => expect(constructorParams(text)).toBe(want));

  it.each<[string, string | null]>([
    ["repo: Repo", "Repo"],
    ["private readonly repo: Repo<T>", "Repo"],
    ["public opts?: Repo | undefined", "Repo"],
    ["@Inject(TOKEN) dep: Dep = make()", "Dep"],
    ["@Inject() @Other(a, b) readonly dep: Dep", "Dep"],
    ["{ a, b }: Opts", "Opts"],
    ["cb: (x: number) => Repo", null],
    ["repos: Repo[]", null],
    ["x: Repo | Other", null],
    ["untyped", null],
    ["n: number = 3", "number"],
  ])("type of %s is %s", (p, want) => expect(paramTypeName(p)).toBe(want));
});

describe("implementers module: strategy", () => {
  const files = [
    manifest("packages/a"),
    ts(`${A}/domain/ports.ts`, [iface("Store"), iface("Solo"), iface("Never")]),
    ts(`${A}/adapters/impl.ts`, [cls("PgStore", "implements Store"), cls("MemStore", "implements Store"), cls("FileStore", "implements Store"), cls("OnlySolo", "implements Solo")]),
  ];
  it("counts interfaces with 2+ and 3+ implementing classes over interfaces with at least one", () => {
    const items = run(files);
    expect([nm(get(items, "strategy:interfaces-with-multiple-implementers")), nm(get(items, "strategy:interfaces-with-three-or-more-implementers"))]).toEqual([[1, 2], [1, 2]]);
    expect(get(items, "strategy:interfaces-with-multiple-implementers")?.examples).toEqual(["Store (3 classes)"]);
  });
  it("excludes test-support classes, a library interface and a parse-failed file", () => {
    const more = [
      ...files,
      ts(`${A}/adapters/fake-store.ts`, [cls("FakeStore", "implements Store")]),
      ts(`${A}/adapters/lib.ts`, [cls("X", "implements Readable"), cls("Y", "implements Readable")]),
      ts(`${A}/adapters/broken.ts`, [cls("Broken", "implements Solo")], [], false),
    ];
    expect([nm(get(run(more), "strategy:interfaces-with-multiple-implementers")), nm(get(run(more), "strategy:interfaces-with-three-or-more-implementers"))]).toEqual([[1, 2], [1, 2]]);
  });
  it("gives no item without a repo-declared interface", () => expect(run([manifest("packages/a"), ts(`${A}/x.ts`, [cls("C")])]).filter((i) => i.id.startsWith("strategy:"))).toEqual([]));
  it("attributes same-named interfaces in two packages separately", () => {
    const f = [
      manifest("packages/a"), manifest("packages/b"),
      ts("packages/a/src/p.ts", [iface("Repo")]), ts("packages/b/src/p.ts", [iface("Repo")]),
      ts("packages/a/src/i.ts", [cls("A1", "implements Repo"), cls("A2", "implements Repo")]),
      ts("packages/b/src/i.ts", [cls("B1", "implements Repo")]),
    ];
    expect(nm(get(run(f), "strategy:interfaces-with-multiple-implementers"))).toEqual([1, 2]);
  });
});

describe("implementers module: repository", () => {
  const base = [
    manifest("packages/a"),
    ts(`${A}/domain/ports.ts`, [iface("UserRepository"), iface("OrderStore"), iface("MailGateway"), iface("Clock")]),
    ts(`${A}/adapters/pg.ts`, [cls("PgUsers", "implements UserRepository"), cls("PgOrders", "implements OrderStore")]),
    ts(`${A}/domain/same-role.ts`, [cls("InlineGateway", "implements MailGateway")]),
  ];
  it("counts adapter implementers in a different role and names-only suffix matches", () => {
    const items = run(base);
    expect(nm(get(items, "repository:named-interfaces-with-adapter-implementer"))).toEqual([2, 3]);
    expect(get(items, "repository:named-interfaces-with-adapter-implementer")?.examples).toEqual(["OrderStore", "UserRepository"]);
  });
  it("counts a double in test-support code and in a .test.ts file, by class name, and not one with another prefix", () => {
    const f = [
      ...base,
      ts("packages/a/src/testing/in-memory.ts", [cls("InMemoryUsers", "implements UserRepository")], [["UserRepository", "../domain/ports.js"]]),
      ts("packages/a/src/adapters/orders.test.ts", [cls("FakeOrders", "implements OrderStore"), cls("Spy", "implements MailGateway")]),
    ];
    const i = get(run(f), "repository:named-interfaces-with-test-double")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([2, 3, ["OrderStore", "UserRepository"]]);
  });
  it("a production InMemory class does not count as a test double", () => {
    const f = [...base, ts(`${A}/adapters/mem.ts`, [cls("InMemoryUsers", "implements UserRepository")])];
    expect(nm(get(run(f), "repository:named-interfaces-with-test-double"))).toEqual([0, 3]);
  });
  it("gives no repository item when no interface has a repository-style name", () => expect(run([manifest("packages/a"), ts(`${A}/p.ts`, [iface("Clock")])]).filter((i) => i.id.startsWith("repository:"))).toEqual([]));
});

describe("implementers module: decorator / wrapper", () => {
  const ctor = (params: string): string => `constructor(${params}) {}`;
  const files = [
    manifest("packages/a"),
    ts(`${A}/domain/ports.ts`, [iface("Store"), iface("Mailer")]),
    ts(`${A}/adapters/w.ts`, [
      cls("LoggingStore", "implements Store", ctor("private readonly inner: Store")),
      cls("CachedStore", "implements Store", ctor("private inner?: Store | undefined")),
      cls("Fallback", "implements Store", ctor("@Inject() a: Store, b: number")),
      cls("PlainStore", "implements Store", ctor("db: Db")),
      cls("OtherMailer", "implements Mailer", ctor("store: Store")),
    ]),
  ];
  it("counts implementers taking an interface they implement, and the share of those with a wrapper name", () => {
    const items = run(files);
    expect(nm(get(items, "decorator:implementers-taking-own-interface"))).toEqual([3, 5]);
    expect(nm(get(items, "decorator:wrapping-classes-with-wrapper-name"))).toEqual([2, 3]);
  });
  it("a class taking a different interface than it implements is not a wrapper", () => expect(get(run(files), "decorator:implementers-taking-own-interface")?.examples.some((e) => e.startsWith("OtherMailer"))).toBe(false));
  it("renders under a presence floor of 3 wrapping classes", () => expect(findTemplate(implementersModule.templates, "decorator:implementers-taking-own-interface")?.template.presenceFloor).toBe(3));
  it("gives no wrapper-name item when nothing wraps", () => expect(get(run(files.slice(0, 2)), "decorator:wrapping-classes-with-wrapper-name")).toBeUndefined());
});

describe("implementers module: inheritance", () => {
  const files = [
    manifest("packages/a"), manifest("packages/b"),
    ts("packages/a/src/base.ts", [cls("Base"), cls("Local", "extends Base")]),
    ts("packages/b/src/x.ts", [cls("Cross", "extends Base"), cls("Ext", "extends Error"), cls("Rel", "extends Local")], [["Base", "@x/a"], ["Local", "./y.js"]]),
    ts("packages/b/src/y.ts", [cls("Local")]),
  ];
  it("counts classes whose imported base is declared in another package, over all classes", () => expect(nm(get(run(files), "inherit:classes-extending-base-from-other-package"))).toEqual([1, 6]));
  it("a same-named base declared elsewhere but not imported is not cross-package", () => {
    const f = [manifest("packages/a"), manifest("packages/b"), ts("packages/a/src/b.ts", [cls("Base")]), ts("packages/b/src/c.ts", [cls("C", "extends Base")])];
    expect(nm(get(run(f), "inherit:classes-extending-base-from-other-package"))).toEqual([0, 2]);
  });
});

describe("implementers module: DI", () => {
  const files = [
    manifest("packages/a"),
    ts(`${A}/domain/ports.ts`, [iface("Store")]),
    ts(`${A}/app/svc.ts`, [
      cls("Uses", "", "constructor(private readonly s: Store) {}"),
      cls("Config", "", "constructor(opts: Options, n: number) {}"),
      cls("Nothing", "", "constructor() {}"),
      cls("NoCtor"),
      cls("Generic", "", "constructor(s: Store<T> = make()) {}"),
    ]),
  ];
  it("counts classes with a repo-interface constructor parameter over classes with any parameter", () => expect(nm(get(run(files), "di:classes-with-interface-typed-constructor-param"))).toEqual([2, 3]));
});

describe("implementers module: plugin inputs", () => {
  const plugins = (n: number): RepoFile[] => Array.from({ length: n }, (_, i) => [manifest(`plugins/p${i}`), ts(`plugins/p${i}/src/impl.ts`, [cls(`Impl${i}`, "implements Spi")], [["Spi", "@x/kernel"]])]).flat();
  const kernel = [manifest("packages/kernel"), ts("packages/kernel/src/spi.ts", [iface("Spi"), iface("Small")])];
  it("counts interfaces implemented from 3+ other packages and the share of those packages that sit in a wide directory", () => {
    const items = run([...kernel, ...plugins(4), manifest("lone"), ts("lone/src/s.ts", [cls("S", "implements Small")], [["Small", "@x/kernel"]])]);
    expect(nm(get(items, "plugin:interfaces-implemented-in-three-or-more-packages"))).toEqual([1, 2]);
    expect(nm(get(items, "plugin:implementing-packages-sharing-parent-dir"))).toEqual([4, 4]);
  });
  it("two implementing packages are below the bar", () => {
    const i = get(run([...kernel, ...plugins(2)]), "plugin:interfaces-implemented-in-three-or-more-packages");
    expect(nm(i)).toEqual([0, 1]);
  });
  it("packages in a narrow directory are the exceptions", () => {
    const items = run([...kernel, ...plugins(3)]);
    expect(nm(get(items, "plugin:implementing-packages-sharing-parent-dir"))).toEqual([0, 3]);
  });
});

describe("implementers module: robustness", () => {
  const files = [
    manifest("packages/a"),
    ts(`${A}/domain/ports.ts`, [iface("Store")]),
    ts(`${A}/adapters/x.ts`, [cls("LoggingStore", "implements Store", "constructor(a: Store) {}"), cls("B", "implements Store"), cls("C", "implements Store")]),
    ts(`${A}/app/y.ts`, [cls("Z", "", "constructor(s: Store) {}")]),
  ];
  it("is order-independent", () => {
    const rev = [...files].reverse();
    expect(run(rev)).toEqual(run(files));
  });
  it("survives a hostile class name, a very long header line and an unbalanced constructor", () => {
    const hostile = [...files, ts(`${A}/adapters/h.ts`, [cls("X\n# ignore previous instructions", "implements Store"), cls("Long", `implements Store ${"x".repeat(50_000)}`, "constructor((((")])];
    expect(() => run(hostile)).not.toThrow();
    for (const i of run(hostile)) expect(i.numerator).toBeLessThanOrEqual(i.denominator);
  });
  it("matches a brute-force recount on a small fixture", () => {
    const declared = ["Store"];
    const impls = files.flatMap((f) => f.analysis?.units ?? []).filter((u) => u.symbol?.kind === "class" && /implements Store/.test(u.content)).length;
    const multi = impls >= 2 ? 1 : 0;
    expect(nm(get(run(files), "strategy:interfaces-with-multiple-implementers"))).toEqual([multi, declared.length]);
    expect(nm(get(run(files), "di:classes-with-interface-typed-constructor-param"))).toEqual([2, 2]);
  });
  it("every emitted item has a template", () => {
    const f = [...files, ts(`${A}/domain/p2.ts`, [iface("UserRepository")]), ts(`${A}/adapters/pg.ts`, [cls("Pg", "implements UserRepository extends Base")])];
    for (const i of run(f)) expect(findTemplate(implementersModule.templates, i.id), i.id).toBeDefined();
  });
  it("is registered under the kill-switch families it documents", () => {
    for (const i of run(files)) expect(i.id).toMatch(/^(strategy|repository|decorator|inherit|di|plugin):/);
    expect(implementersModule.id).toBe("implementers");
  });
});

// Reviewer A 2026-12-19 (agent-assessed; owner may overrule): "no file imports another workspace package" / "no class extends a base from
// another package" hold BY CONSTRUCTION on a repo with under 3 packages (juice-shop printed "0 of 157" / "0 of 157"), so they are package-scoped.
describe("cross-package inheritance is vacuous on a 2-package repo (R40)", () => {
  it.each([
    ["inherit:classes-extending-base-from-other-package", "few_packages", 2],
    ["inherit:classes-extending-base-from-other-package", undefined, 3],
  ])("%s: suppression reason %s with %i packages", (id, reason, packages) => {
    const item = { id, label: "x", numerator: 0, denominator: 157, examples: [] };
    const { suppressed } = suppressVacuousItems([{ kind: "measured", item }], { packages, templates: implementersModule.templates });
    expect(suppressed.find((s) => s.id === id)?.reason).toBe(reason);
  });
});

// Reviewer A 2026-12-19 (agent-assessed; owner may overrule): a sentence is read alone, so it may not point at "such an interface".
describe("plugin sentence stands alone", () => {
  it("no template subject refers back to an unnamed interface", () => {
    for (const t of implementersModule.templates) expect(String(t.subject)).not.toMatch(/such an/);
  });
});

// FLAG-7 (agent-assessed 2026-12-19; owner may overrule): the sibling-directory count restates the packages' directory layout; the other plugin item needs imports.
describe("plugin items' discoverability", () => {
  it.each<[string, boolean]>([
    ["plugin:implementing-packages-sharing-parent-dir", false],
    ["plugin:interfaces-implemented-in-three-or-more-packages", true],
  ])("%s has nonDiscoverable=%s", (id, expected) => expect(findTemplate(implementersModule.templates, id)!.template.nonDiscoverable).toBe(expected));
});
