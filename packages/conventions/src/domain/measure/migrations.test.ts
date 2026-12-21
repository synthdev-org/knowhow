import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { migrationsModule } from "./migrations.js";
import { testContext } from "./test-context.js";

const sql = (path: string, content: string): RepoFile => ({ path, language: "sql", content });
const pkgJson = (dir: string): RepoFile => ({ path: `${dir}/package.json`, language: "json", content: `{"name":"${dir.replace("/", "-")}"}` });
const run = (files: RepoFile[]) => Object.fromEntries(migrationsModule.measure(testContext(files)).map((i) => [i.id, `${i.numerator}/${i.denominator}`]));

const dir = (pkg: string, names: string[], body = "CREATE TABLE t (id int);"): RepoFile[] => names.map((n) => sql(`${pkg}/migrations/${n}`, body));

describe("migrations module", () => {
  it.each([
    ["all numeric prefixes", ["001_a.sql", "002_b.sql", "003_c.sql"], "3/3"],
    ["timestamp and flyway prefixes count, a bare name does not", ["20240101_a.sql", "V2__b.sql", "init.sql"], "2/3"],
  ])("counts ordered prefixes: %s", (_n, names, want) => {
    expect(run([pkgJson("a"), ...dir("a", names)])["migrations:files-with-ordered-prefix"]).toBe(want);
  });

  it("has no per-directory file floor: a directory of two migrations is counted like any other (W7)", () => {
    const got = run([pkgJson("a"), ...dir("a", ["001.sql", "002.sql"]), pkgJson("b"), ...dir("b", ["001.sql", "x.sql", "003.sql"])]);
    expect(got["migrations:files-with-ordered-prefix"]).toBe("4/5");
  });

  it.each([
    ["a year sub-directory below migrations", "a/migrations/2024/001.sql"],
    ["a migrations directory nested in a service directory", "a/signal/api/migrations/001.sql"],
    ["a db/migrate directory", "a/db/migrate/001.sql"],
  ])("counts a migration file in %s and keeps its CREATE TABLE as owned (W7)", (_n, path) => {
    const got = run([pkgJson("a"), sql(path, "CREATE TABLE t (id int);")]);
    expect([got["migrations:files-with-ordered-prefix"], got["migrations:packages-keeping-create-table-in-own-migrations"]]).toEqual(["1/1", "1/1"]);
  });

  it.each([
    ["DROP NOT NULL", "ALTER TABLE a ALTER COLUMN b DROP NOT NULL;", true],
    ["DROP DEFAULT", "ALTER TABLE a ALTER COLUMN b DROP DEFAULT;", true],
    ["DROP in a trailing comment", "ALTER TABLE a ADD c int; -- DROP TABLE a later", true],
    ["a column named drop_reason", "ALTER TABLE a ADD drop_reason text;", true],
    ["DROP TABLE", "DROP TABLE IF EXISTS a;", false],
    ["DROP COLUMN", "ALTER TABLE a DROP COLUMN b;", false],
    ["DROP INDEX", "DROP INDEX i;", false],
    ["DROP SCHEMA", "DROP SCHEMA s CASCADE;", false],
    ["TRUNCATE", "TRUNCATE a;", false],
  ])("destructive means DROP TABLE, COLUMN, INDEX or SCHEMA or TRUNCATE: %s", (_n, body, clean) => {
    expect(run([pkgJson("a"), sql("a/migrations/001.sql", body)])["migrations:files-without-destructive-statements"]).toBe(clean ? "1/1" : "0/1");
  });

  it("ignores .sql files outside a migration-named directory and test paths", () => {
    const files = [pkgJson("a"), sql("a/queries/001.sql", "x"), sql("a/queries/002.sql", "x"), sql("a/queries/003.sql", "x"), ...dir("a", ["001.sql", "002.sql", "003.sql"]).map((f) => ({ ...f, path: f.path.replace("a/", "a/test/") }))];
    expect(run(files)["migrations:files-with-ordered-prefix"]).toBeUndefined();
  });

  it("flags DROP and TRUNCATE outside comments only, including block comments", () => {
    const files = [
      pkgJson("a"),
      sql("a/migrations/001.sql", "CREATE TABLE a (id int);"),
      sql("a/migrations/002.sql", "-- drop the old one\n/* TRUNCATE x; */\nALTER TABLE a ADD c int;"),
      sql("a/migrations/003.sql", "DROP TABLE a;"),
      sql("a/migrations/004.sql", "truncate table a;"),
    ];
    expect(run(files)["migrations:files-without-destructive-statements"]).toBe("2/4");
  });

  it("counts a package keeping every CREATE TABLE in migrations, and one that also creates elsewhere as not", () => {
    const files = [
      pkgJson("a"), pkgJson("b"), pkgJson("c"),
      ...dir("a", ["001.sql", "002.sql", "003.sql"]),
      ...dir("b", ["001.sql", "002.sql", "003.sql"]),
      sql("b/db/extra.sql", "CREATE TABLE loose (id int);"),
      sql("c/db/only.sql", "CREATE TABLE c1 (id int);"),
    ];
    expect(run(files)["migrations:packages-keeping-create-table-in-own-migrations"]).toBe("1/3");
  });

  it("detects row-level security via ALTER TABLE across lines and via CREATE POLICY with a quoted name", () => {
    const files = [
      pkgJson("a"),
      sql("a/db/schema.sql", "CREATE TABLE one (id int);\nCREATE TABLE two (id int);\nCREATE TABLE three (id int);\nCREATE TABLE four (id int);"),
      sql("a/db/rls.sql", 'ALTER TABLE public.one\n  ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "tenant iso" ON "two" USING (true);\nALTER TABLE three DISABLE ROW LEVEL SECURITY;\n-- ALTER TABLE four ENABLE ROW LEVEL SECURITY;'),
    ];
    expect(run(files)["data:tables-with-row-level-security"]).toBe("2/4");
  });

  it("is order independent", () => {
    const files = [pkgJson("a"), ...dir("a", ["001.sql", "002.sql", "x.sql"]), sql("a/db/r.sql", "ALTER TABLE t ENABLE ROW LEVEL SECURITY;")];
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("survives an adversarial long line, a hostile table name and a sensitive file", () => {
    const files = [
      pkgJson("a"),
      ...dir("a", ["001.sql", "002.sql", "003.sql"], `CREATE TABLE ${"x".repeat(10)} (id int); ${"DROP ".repeat(5000)}`),
      sql("a/migrations/.env.sql", "DROP TABLE secrets;"),
      sql("a/db/h.sql", "CREATE TABLE \"a'; DROP\" (x int);"),
    ];
    expect(() => run(files)).not.toThrow();
  });

  it("matches the brute-force recount oracle on a small fixture", () => {
    const names = ["001_a", "002_b", "x_c", "004_d", "V5__e"];
    const bodies = ["CREATE TABLE t1 (a int);", "DROP TABLE t1;", "SELECT 1;", "TRUNCATE t1;", "-- drop\nSELECT 2;"];
    const files = [pkgJson("a"), ...names.map((n, i) => sql(`a/migrations/${n}.sql`, bodies[i]!))];
    const ordered = names.filter((n) => /^(\d|[vV]\d)/.test(n)).length;
    const clean = bodies.filter((b) => !/drop\s+table|truncate/i.test(b.replace(/^--.*$/gm, ""))).length;
    const got = run(files);
    expect(got["migrations:files-with-ordered-prefix"]).toBe(`${ordered}/5`);
    expect(got["migrations:files-without-destructive-statements"]).toBe(`${clean}/5`);
  });

  it("has a template for every item id", () => {
    for (const id of ["migrations:files-with-ordered-prefix", "migrations:packages-keeping-create-table-in-own-migrations", "migrations:files-without-destructive-statements", "data:tables-with-row-level-security"]) {
      expect(findTemplate(migrationsModule.templates, id)).toBeDefined();
    }
  });
});
