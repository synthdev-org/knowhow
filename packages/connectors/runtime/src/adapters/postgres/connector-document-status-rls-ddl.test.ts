// Drift guard: the migration file cannot literally `import` tenancy/'s
// `tenantIsolationRlsDdl()` TS helper (migrations are plain .sql, executed as
// raw text by apps/server/src/bootstrap/migrate.ts — see
// migrations/0008_create_connector_document_status.sql's own comment), so
// this asserts the migration's RLS section is byte-for-byte the same DDL
// tenancy/'s canonical, exported helper produces for this table — the same
// convention as this package's own rls-ddl.test.ts (connector_sync_state),
// push-inbox-rls-ddl.test.ts, and manifest-reconciliation-rls-ddl.test.ts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0008_create_connector_document_status.sql");

describe("connector_document_status RLS DDL", () => {
  it("matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim", () => {
    const migrationSql = readFileSync(MIGRATION_PATH, "utf-8");
    const canonicalDdl = tenantIsolationRlsDdl("connector_document_status");

    expect(migrationSql).toContain(canonicalDdl);
  });
});
