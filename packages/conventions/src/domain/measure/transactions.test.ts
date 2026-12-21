import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { transactionsModule } from "./transactions.js";
import { testContext } from "./test-context.js";

const f = (path: string, content: string): RepoFile => ({ path, language: path.split(".").pop()!, content });
const pkg = (d: string): RepoFile => f(`${d}/package.json`, `{"name":"${d}"}`);
const run = (files: RepoFile[]) => Object.fromEntries(transactionsModule.measure(testContext(files)).map((i) => [i.id, `${i.numerator}/${i.denominator}`]));
const base = [pkg("a"), pkg("b"), pkg("c"), f("a/src/x.ts", "export const x = 1;"), f("b/src/y.ts", "export const y = 1;"), f("c/src/z.ts", "export const z = 1;")];

describe("transactions module markers", () => {
  it.each([
    ["sql BEGIN;", "a/db/m.sql", "BEGIN;\nSELECT 1;\nCOMMIT;", 1],
    ["sql START TRANSACTION", "a/db/m.sql", "START TRANSACTION;", 1],
    ["plpgsql bare BEGIN is not a boundary", "a/db/m.sql", "CREATE FUNCTION f() AS $$\nBEGIN\n RETURN 1;\nEND $$;", 0],
    ["commented sql marker", "a/db/m.sql", "-- COMMIT;\n/* BEGIN; */\nSELECT 1;", 0],
    ["literal that is the statement", "a/src/t.ts", "await q('BEGIN');", 1],
    ["lower-case literal commit is not SQL", "a/src/t.ts", "git(\"commit\");", 0],
    ["prose literal containing BEGIN", "a/src/t.ts", "log('we BEGIN the work');", 0],
    ["knex .transaction(", "a/src/t.ts", "await db.transaction(async (t) => {});", 1],
    ["prisma $transaction", "a/src/t.ts", "await prisma.$transaction([]);", 1],
    ["withTransaction", "a/src/t.ts", "withTransaction(fn);", 1],
    ["java @Transactional", "a/src/T.java", "@Transactional\nclass T {}", 1],
    ["go .Begin( in go", "a/src/t.go", "tx, _ := db.Begin()", 1],
    ["go .Begin( in ts is not a marker", "a/src/t.ts", "x.Begin();", 0],
    ["python atomic", "a/src/t.py", "with transaction.atomic():\n  pass", 1],
    ["marker in a comment", "a/src/t.ts", "// db.transaction(x)", 0],
    ["marker in a test file", "a/src/t.test.ts", "db.transaction(x)", 0],
  ])("%s", (_n, path, content, want) => {
    const got = run([...base, f(path, content)])["tx:packages-with-transaction-boundaries"];
    expect(got).toBe(want ? `1/3` : undefined);
  });
});

describe("transactions module items", () => {
  it("counts packages, roles and own-table scope against a hand recount", () => {
    const files = [
      ...base,
      f("a/db/001.sql", "CREATE TABLE orders (id int);"),
      f("b/db/001.sql", "CREATE TABLE users (id int);"),
      f("a/adapters/repo.ts", "db.transaction(async () => { q(`INSERT INTO orders VALUES (1)`) });"),
      f("a/adapters/repo2.ts", "db.transaction(async () => { q(`UPDATE users SET x=1`) });"),
      f("b/app/svc.ts", "db.transaction(async () => {});"),
    ];
    expect(run(files)).toEqual({
      "tx:packages-with-transaction-boundaries": "2/3",
      "tx:boundary-files-in-role:adapters": "2/3",
      "tx:boundary-files-in-role:app": "1/3",
      "tx:boundary-files-touching-only-own-tables": "1/2",
    });
  });

  it("is order independent", () => {
    const files = [...base, f("a/src/t.ts", "db.transaction(x)"), f("b/src/t.ts", "withTransaction(x)")];
    const a = transactionsModule.measure(testContext(files));
    const b = transactionsModule.measure(testContext([...files].reverse()));
    expect(b).toEqual(a);
  });

  // FLAG-4: slices of at most half the boundary files restate examples (discoverable); a majority slice is not.
  it.each([
    ["1 of 10", 1, 9, true],
    ["1 of 2 (the half boundary)", 1, 1, true],
    ["6 of 10", 6, 4, false],
    ["2 of 3", 2, 1, false],
  ])("role slice %s sets discoverable=%s", (_n, inA, inB, want) => {
    const mk = (dir: string, k: number) => Array.from({ length: k }, (_, i) => f(`a/${dir}/t${i}.ts`, "db.transaction(x)"));
    const items = transactionsModule.measure(testContext([...base, ...mk("adapters", inA), ...mk("app", inB)]));
    expect(items.find((i) => i.id === "tx:boundary-files-in-role:adapters")!.discoverable === true).toBe(want);
    expect(items.find((i) => i.id === "tx:packages-with-transaction-boundaries")!.discoverable).toBeUndefined();
  });

  // C9: counted only over parsed in-package boundary files; examples are the exceptions.
  it("counts boundary files importing no other workspace package, excluding unparsed files from M", () => {
    const parsed = (path: string, from: string[]): RepoFile => ({ ...f(path, "db.transaction(x)"), analysis: { units: [], imports: from.map((m) => ({ importedName: "x", fromModule: m, usedBy: [] })) } });
    const files = [...base, parsed("a/src/one.ts", ["zod"]), parsed("a/src/two.ts", ["../../b/src/y.js"]), parsed("b/src/three.ts", []), f("c/src/t.go", "tx, _ := db.Begin()")];
    const i = transactionsModule.measure(testContext(files)).find((x) => x.id === "tx:boundary-files-importing-no-other-package")!;
    expect([i.numerator, i.denominator, i.examples]).toEqual([2, 3, ["a/src/two.ts"]]);
    const t = findTemplate(transactionsModule.templates, i.id)!.template;
    expect(String(t.rest)).toContain("does not span modules");
    expect(t.exampleKind).toBe("exceptions");
  });

  it("gives no item when nothing is a boundary", () => expect(run(base)).toEqual({}));
  it("skips sensitive and over-long inputs without throwing", () => {
    const long = `db.transaction(${"x".repeat(5000)})`;
    expect(run([...base, f("a/src/.env", "db.transaction(x)"), f("a/src/long.ts", long)])).toEqual({});
  });
  it("renders every emitted id through a template, never an absence claim", () => {
    for (const id of ["tx:packages-with-transaction-boundaries", "tx:boundary-files-in-role:app", "tx:boundary-files-touching-only-own-tables"]) expect(findTemplate(transactionsModule.templates, id)).toBeDefined();
    expect(JSON.stringify(transactionsModule.templates)).not.toMatch(/cross-module|no cross/i);
  });
});
