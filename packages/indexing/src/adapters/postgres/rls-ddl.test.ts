// Drift guard: migration files cannot literally `import` tenancy/'s
// `tenantIsolationRlsDdl()` TS helper (migrations are plain .sql, executed as
// raw text by apps/server/src/bootstrap/migrate.ts), so this asserts each of
// indexing/'s ten tenant-scoped tables' RLS section is byte-for-byte the same
// DDL tenancy/'s canonical, exported helper produces for that table — the
// same convention llm-usage/'s and identity/'s own rls-ddl.test.ts already
// established (packages/llm-usage/src/adapters/postgres/rls-ddl.test.ts).
// `entities`/`links`/`communities` (0008-0010, Layer 4, plan-phase-5.md)
// added this stage — this is the unit-test assertion the stage's own brief
// calls for ("All three get FORCE ROW LEVEL SECURITY + the tenant_isolation
// policy, reused byte-for-byte from tenancy's template — assert this in a
// unit test"). `0011`'s two SECURITY DEFINER functions carry no RLS DDL of
// their own (they exist specifically to bypass RLS via function-owner
// privilege for a narrow, single-column lookup — see that migration's own
// header comment) and are deliberately not asserted here. `fact_conflicts`
// (0012, spec-reconciliation.md) added at this stage, same template.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const TABLES_AND_MIGRATIONS: Array<{ table: string; migration: string }> = [
  { table: "documents", migration: "migrations/0001_create_documents.sql" },
  { table: "chunks", migration: "migrations/0002_create_chunks.sql" },
  { table: "embeddings", migration: "migrations/0003_create_embeddings.sql" },
  { table: "fact_context", migration: "migrations/0004_create_fact_context.sql" },
  { table: "propositions", migration: "migrations/0005_create_propositions.sql" },
  { table: "fact_supersessions", migration: "migrations/0006_create_fact_supersessions.sql" },
  { table: "summaries", migration: "migrations/0007_create_summaries.sql" },
  { table: "entities", migration: "migrations/0008_create_entities.sql" },
  { table: "links", migration: "migrations/0009_create_links.sql" },
  { table: "communities", migration: "migrations/0010_create_communities.sql" },
  { table: "fact_conflicts", migration: "migrations/0012_create_fact_conflicts.sql" },
  // code_resolution_cursor (0017, docs/plans/plan-code-ast-analysis.md
  // Phase 4's DocumentStore-widening prerequisite) — added this stage, same
  // template.
  { table: "code_resolution_cursor", migration: "migrations/0017_create_code_resolution_cursor.sql" },
  // cross_tenant_link_backup (0018, docs/plans/plan-workstream-d.md Phase 2's
  // cross-tenant-leakage audit/remediation toolchain) — added this stage,
  // same template.
  { table: "cross_tenant_link_backup", migration: "migrations/0018_create_cross_tenant_link_backup.sql" },
  // memory_costing_settings (0029, spec-shared-memory.md P4-D1), same template.
  { table: "memory_costing_settings", migration: "migrations/0029_create_memory_costing_settings.sql" },
];

describe("indexing/'s tables' RLS DDL", () => {
  it.each(TABLES_AND_MIGRATIONS)(
    "$table's migration matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim",
    ({ table, migration }) => {
      const migrationSql = readFileSync(path.join(CURRENT_DIR, migration), "utf-8");
      const canonicalDdl = tenantIsolationRlsDdl(table);

      expect(migrationSql).toContain(canonicalDdl);
    },
  );
});
