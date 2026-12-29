// lexlegis law (structural) (plan-agent-memory.md Phase 3, LL3-1): hardcoded migration lists in test harnesses must not rot.
//  - the migration numbers of each scanned directory are unique and contiguous from 0001;
//  - a harness that lists the second-newest migration of a directory must list the newest too, unless it is one of the named
//    selective suites below (each says why): so the next added migration (the one that bit Phase 3, 0028 and 0014) turns up as
//    a failure in every full-list harness instead of as a runtime "column does not exist" in CI.
// The shared harnesses laws/db/db-support.ts and conventions' pg-world are pinned to carry the newest indexing migration.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const ROOT = join(import.meta.dirname, "..");
const DIRS = {
  indexing: "packages/indexing/src/adapters/postgres/migrations",
  runtime: "packages/connectors/runtime/src/adapters/postgres/migrations",
} as const;
// Selective suites: they name a hand-picked subset of migrations on purpose.
const SELECTIVE = new Set([
  "packages/indexing/src/adapters/postgres/pg-index-query.integration.test.ts", // read-path suite: inserts rows by SQL, never through the upsert that writes expires_at
  "packages/indexing/src/adapters/postgres/documents-visibility-migration.integration.test.ts", // tests 0027 itself
  "packages/indexing/src/adapters/postgres/pg-memory-costing-store.integration.test.ts", // tests the costing tables alone (0029, 0030): 0031 alters documents, which that DB never creates
  "laws/db/memory-costing-isolation.test.ts", // costing tables alone, as above
  "laws/db/memory-costing-patch-merge.test.ts", // costing tables alone, as above
  "laws/memory-costing-settings-from-db.test.ts", // costing tables alone, as above
  "packages/indexing/src/adapters/postgres/rls-ddl.test.ts", // RLS drift guard: lists only table-creating migrations (0030 is an ALTER COLUMN)
]);

const names = (dir: string) => readdirSync(join(ROOT, dir)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const disk = { indexing: names(DIRS.indexing), runtime: names(DIRS.runtime) };

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules" || n === "dist" || n === ".git") return [];
    return lstatSync(p).isDirectory() ? walk(p) : /\.(ts|mjs)$/.test(n) && /(test|support|harness|world|db-support)/.test(p) ? [p] : [];
  });
}
const files = ["packages", "apps", "laws"].flatMap((d) => walk(join(ROOT, d))).map((p) => ({ rel: p.slice(ROOT.length + 1), src: readFileSync(p, "utf8") }));
const named = (src: string) => new Set(src.match(/\b\d{4}_[a-z0-9_]+\.sql\b/g) ?? []);

class MigrationListsLaw extends Law {
  given() {}
  actions() { return [action("scan", {}, async () => {})]; }
  check(c: C) {
    for (const [k, list] of Object.entries(disk)) {
      list.forEach((f, i) => c.verify(Number(f.slice(0, 4)) === i + 1, `${k} migrations are not contiguous at ${f}`));
    }
    let checked = 0;
    for (const { rel, src } of files) {
      const n = named(src);
      for (const [k, list] of Object.entries(disk)) {
        const secondNewest = list.at(-2)!;
        const newest = list.at(-1)!;
        if (n.has(secondNewest) && src.includes(k === "indexing" ? "indexing" : "runtime") && !SELECTIVE.has(rel)) {
          checked++;
          c.verify(n.has(newest), `${rel} lists ${secondNewest} but not ${newest} (${k})`);
        }
      }
    }
    c.verify(checked >= 5, `scan went blind: only ${checked} full-list harnesses found`);
    const dbSupport = files.find((f) => f.rel === "laws/db/db-support.ts")!.src;
    const pgWorld = files.find((f) => f.rel.endsWith("conventions/src/testing/pg-world.ts"))?.src ?? "";
    c.verify(named(dbSupport).has(disk.indexing.at(-1)!), "laws/db/db-support.ts lacks the newest indexing migration");
    c.verify(pgWorld.includes(disk.indexing.at(-1)!.replace(/\.sql$/, "")), "conventions pg-world lacks the newest indexing migration");
  }
}
lawTest(() => new MigrationListsLaw());
