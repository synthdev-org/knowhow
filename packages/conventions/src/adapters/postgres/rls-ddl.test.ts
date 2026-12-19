// Drift guard: the migration's RLS section must be byte-for-byte tenancy/'s canonical template (same convention as
// indexing/'s and llm-usage/'s rls-ddl.test.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tenantIsolationRlsDdl } from "@knowhow/tenancy";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations/0001_create_convention_run.sql");

describe("convention_run RLS DDL", () => {
  it("matches tenancy/'s canonical tenantIsolationRlsDdl() template verbatim", () => {
    expect(readFileSync(MIGRATION, "utf-8")).toContain(tenantIsolationRlsDdl("convention_run"));
  });
});
