// Drift guard: the migration file cannot literally `import` tenancy/'s
// `tenantIsolationRlsDdl()` TS helper (migrations are plain .sql, executed as
// raw text by apps/server/src/bootstrap/migrate.ts), so this asserts the
// migration's RLS section is byte-for-byte the same DDL tenancy/'s
// canonical, exported helper produces for this table — mirrors
// push-inbox-rls-ddl.test.ts's own drift guard for connector_push_inbox,
// kept as a SEPARATE file for the same reason that one is separate from
// rls-ddl.test.ts (each file scopes to exactly one table).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0006_create_connector_manifest_reconciliation.sql");

describe("connector_manifest_reconciliation RLS DDL", () => {
  it("matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim", () => {
    const migrationSql = readFileSync(MIGRATION_PATH, "utf-8");
    const canonicalDdl = tenantIsolationRlsDdl("connector_manifest_reconciliation");

    expect(migrationSql).toContain(canonicalDdl);
  });
});
