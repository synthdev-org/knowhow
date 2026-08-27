// Drift guard: the migration file cannot literally `import` tenancy/'s
// `tenantIsolationRlsDdl()` TS helper (migrations are plain .sql, executed as
// raw text by apps/server/src/bootstrap/migrate.ts — see
// migrations/0001_create_connector_sync_state.sql's own comment), so this
// asserts the migration's RLS section is byte-for-byte the same DDL
// tenancy/'s canonical, exported helper produces for this table — mirrors
// rls-ddl.test.ts's own drift guard for connector_sync_state, kept as a
// SEPARATE file (not a new describe block in that one) since that file's own
// header scopes it to connector_sync_state specifically.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0005_create_connector_push_inbox.sql");

describe("connector_push_inbox RLS DDL", () => {
  it("matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim", () => {
    const migrationSql = readFileSync(MIGRATION_PATH, "utf-8");
    const canonicalDdl = tenantIsolationRlsDdl("connector_push_inbox");

    expect(migrationSql).toContain(canonicalDdl);
  });
});
