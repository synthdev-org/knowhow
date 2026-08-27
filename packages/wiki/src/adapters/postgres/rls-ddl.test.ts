// Drift guard: migration files cannot literally `import` tenancy/'s
// `tenantIsolationRlsDdl()` TS helper (migrations are plain .sql, executed
// as raw text by apps/server/src/bootstrap/migrate.ts), so this asserts
// each of wiki/'s tenant-scoped tables' RLS section is byte-for-byte
// the same DDL tenancy/'s canonical, exported helper produces for that
// table — the same convention llm-usage/'s, indexing/'s, and identity/'s
// own migrations already established
// (packages/indexing/src/adapters/postgres/rls-ddl.test.ts).
//
// Every wiki.* table is schema-qualified ("wiki.<table>") — unlike
// indexing/'s/llm-usage/'s bare table names, since wiki/ owns a dedicated
// Postgres schema (spec-wiki.md "Data model": "CREATE SCHEMA wiki;").
// tenantIsolationRlsDdl() takes the fully-qualified name as its one
// parameter for exactly this reason (see that helper's own doc comment).
// wiki.confluence_export_config (migrations/0006, docs/plans/
// plan-complete-wiki.md Phase 4) is the sixth; wiki.confluence_export_page_map
// (migrations/0007, docs/plans/plan-complete-wiki.md Phase 5) is the
// seventh.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const TABLES_AND_MIGRATIONS: Array<{ table: string; migration: string }> = [
  { table: "wiki.tenant_config", migration: "migrations/0001_create_tenant_config.sql" },
  { table: "wiki.page", migration: "migrations/0002_create_page.sql" },
  { table: "wiki.redirect", migration: "migrations/0003_create_redirect.sql" },
  { table: "wiki.structure_change_proposal", migration: "migrations/0004_create_structure_change_proposal.sql" },
  { table: "wiki.structure_observation", migration: "migrations/0005_create_structure_observation.sql" },
  { table: "wiki.confluence_export_config", migration: "migrations/0006_create_confluence_export_config.sql" },
  { table: "wiki.confluence_export_page_map", migration: "migrations/0007_create_confluence_export_page_map.sql" },
];

describe("wiki/'s tenant-scoped tables' RLS DDL", () => {
  it.each(TABLES_AND_MIGRATIONS)(
    "$table's migration matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim",
    ({ table, migration }) => {
      const migrationSql = readFileSync(path.join(CURRENT_DIR, migration), "utf-8");
      const canonicalDdl = tenantIsolationRlsDdl(table);

      expect(migrationSql).toContain(canonicalDdl);
    },
  );
});
