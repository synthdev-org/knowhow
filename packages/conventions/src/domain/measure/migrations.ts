// Entry 32: data ownership and migrations (plan-conventions-pattern-catalog.md). Deterministic, names plus `.sql` text only.
// Decisions marked agent-assessed 2026-12-19; owner may overrule.
//  - A migration file is a `.sql` file with a directory NAMED `migrations`, `migrate` or `schema` anywhere above it (`db/migrate` is
//    covered by `migrate`, `migrations/2024/*.sql` and `signal/*/migrations/*.sql` by the nested rule). There is NO per-directory file
//    floor: a directory of one or two migrations is counted like any other (W7: the old floor of 3 dropped real directories from M unstated).
//  - "Ordered prefix" = the file name starts with a digit or a Flyway-style `V<digit>`/`v<digit>`.
//  - "Destructive" = `DROP TABLE|COLUMN|INDEX|SCHEMA` or `TRUNCATE` outside comments (whole-line, trailing `--` and block comments are
//    stripped). `DROP NOT NULL`, `DROP DEFAULT`, `DROP CONSTRAINT` and DROP of a view, type or function are NOT destructive here. An up/down
//    file's `DROP` in its down section counts as destructive.
//  - RLS is detected from `ALTER TABLE t ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY p ON t`, name-based (schema ignored);
//    RLS configured through an ORM or a non-.sql file is invisible.
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { isTestPath } from "../layering.js";
import { isSensitivePath } from "../sensitive-names.js";
import type { ClaimTemplate, MeasureModule } from "./module.js";
import { getOrSet, byString, CREATE_TABLE, creatorsOf, item, MAX_TABLES, stripComments } from "./shared.js";

const MIGRATION_DIR_NAMES = new Set(["migrations", "migrate", "schema"]);
const ORDERED_PREFIX = /^(?:\d|[vV]\d)/;
const CREATE_TABLE_ONCE = new RegExp(CREATE_TABLE.source, "i");
const DESTRUCTIVE = /\bDROP\s+(?:TABLE|COLUMN|INDEX|SCHEMA)\b|\bTRUNCATE\b/i;
const withoutInlineComments = (text: string): string => stripComments(text).replace(/--[^\n]*/g, "");
const RLS_ENABLE = /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?\s+[^;]{0,500}?\bENABLE\s+ROW\s+LEVEL\s+SECURITY/gi;
const RLS_POLICY = /\bCREATE\s+POLICY\s+(?:"[^"\n]{0,200}"|\w+)\s+ON\s+(?:ONLY\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;

const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const usableSql = (f: RepoFile): boolean =>
  f.path.endsWith(".sql") && !isTestPath(f.path) && !isSensitivePath(f.path) && f.content !== undefined && f.content.length <= MAX_STRING_CHARS;

/** True when any directory above the file is named like a migration directory. */
const inMigrationDir = (path: string): boolean => path.split("/").slice(0, -1).some((d) => MIGRATION_DIR_NAMES.has(d));

function measure(ctx: Parameters<MeasureModule["measure"]>[0]): MeasuredItem[] {
  const { files } = ctx.view;
  const out: MeasuredItem[] = [];
  const migFiles = files.filter((f) => usableSql(f) && inMigrationDir(f.path));

  if (migFiles.length > 0) {
    const ordered = migFiles.filter((f) => ORDERED_PREFIX.test(baseOf(f.path)));
    out.push(item("migrations:files-with-ordered-prefix", "files in migration directories whose name starts with a numeric or timestamp ordering prefix", ordered.length, migFiles.length, ordered.map((f) => f.path)));
    const clean = migFiles.filter((f) => !DESTRUCTIVE.test(withoutInlineComments((f.content ?? ""))));
    out.push(item("migrations:files-without-destructive-statements", "SQL migration files with no DROP TABLE, DROP COLUMN, DROP INDEX, DROP SCHEMA or TRUNCATE statement", clean.length, migFiles.length, clean.map((f) => f.path)));

    // Per package: every .sql file holding a CREATE TABLE, and whether each sits in a migration directory.
    const creating = new Map<string, { all: boolean }>();
    for (const f of files) {
      if (!usableSql(f)) continue;
      const pkg = ctx.view.unitOf(f.path);
      if (pkg === null || !ctx.view.linesOf(f).some((l) => CREATE_TABLE_ONCE.test(l))) continue;
      const cur = getOrSet(creating, pkg, () => ({ all: true }));
      if (!inMigrationDir(f.path)) cur.all = false;
    }
    const keeping = [...creating].filter(([, v]) => v.all).map(([p]) => p);
    out.push(item("migrations:packages-keeping-create-table-in-own-migrations", "packages that create SQL tables and keep every CREATE TABLE statement in a migrations directory of the package", keeping.length, creating.size, keeping));
  }

  const tables = [...creatorsOf(files, ctx.units).keys()].sort(byString).slice(0, MAX_TABLES);
  if (tables.length > 0) {
    const secured = new Set<string>();
    for (const f of files) {
      if (!usableSql(f)) continue;
      const text = stripComments((f.content ?? ""));
      for (const re of [RLS_ENABLE, RLS_POLICY]) for (const m of text.matchAll(re)) secured.add(m[1].toLowerCase());
    }
    const hit = tables.filter((t) => secured.has(t));
    out.push(item("data:tables-with-row-level-security", "SQL tables created in .sql files that have row-level security enabled or a policy defined", hit.length, tables.length, hit));
  }
  return out;
}

const templates: readonly ClaimTemplate[] = [
  { match: "migrations:files-with-ordered-prefix", kind: "migration-ordering", title: "Migration ordering", subject: "files in migration directories", rest: "start with a numeric or timestamp ordering prefix", exampleKind: "satisfying", nonDiscoverable: false },
  { match: "migrations:packages-keeping-create-table-in-own-migrations", kind: "migration-ownership", title: "Migration ownership", subject: "packages that create SQL tables", rest: "keep every CREATE TABLE statement in a migrations directory of the package", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
  { match: "migrations:files-without-destructive-statements", kind: "migration-safety", title: "Migration safety", subject: "SQL migration files", rest: "contain no DROP TABLE, DROP COLUMN, DROP INDEX, DROP SCHEMA or TRUNCATE statement", exampleKind: "satisfying", nonDiscoverable: true },
  { match: "data:tables-with-row-level-security", kind: "data-row-level-security", title: "Row-level security", subject: "SQL tables created in .sql files", rest: "have row-level security enabled or a policy defined", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
];

export const migrationsModule: MeasureModule = {
  id: "migrations",
  family: "migrations",
  languages: ["sql"],
  status: "experimental",
  maxItems: 4,
  measure,
  templates,
};
