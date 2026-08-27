-- tenancy/ owns exactly this one table (architecture rule 11 — one module,
-- one data owner). Reproduced faithfully from docs/specs/spec-tenancy.md's
-- "Schema" section, all NOT NULL/DEFAULT constraints carried through.
--
-- No RLS on this table: it has no tenant_id column to key a policy on — it
-- is the registry tenant-scoped tables are resolved *against*, not itself
-- tenant-scoped data. Access is restricted at the application layer (only
-- tenancy/app writes it), per spec-tenancy.md's "Schema" note.
--
-- gen_random_uuid() is built into Postgres core since v13 (no pgcrypto
-- extension needed) — safe given Postgres is pinned to 16.
--
-- `IF NOT EXISTS` on the table (not just the schema) is deliberate, not
-- sloppy idempotency: this exact file is also read and applied verbatim by
-- packages/identity/src/adapters/postgres/identity-resolution.integration
-- .test.ts as its FK-fixture stand-in for tenancy.tenant (see that suite's
-- header comment) — a real, documented cross-suite ordering hazard on a
-- shared compose/CI Postgres instance where that untracked stand-in can
-- already exist by the time the composition root's own tracked
-- `runMigrations` reaches this file. Without `IF NOT EXISTS` here, that
-- collision fails the whole migration run with "relation already exists"
-- even though the table's shape is identical (same file, applied twice).
-- This is additive/defensive only — it changes no column, constraint, or
-- default; a genuinely-already-tracked run never reaches this statement
-- twice (schema_migrations already guards that), so this guard only ever
-- fires against the untracked-stand-in scenario described above.

CREATE SCHEMA IF NOT EXISTS tenancy;

CREATE TABLE IF NOT EXISTS tenancy.tenant (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key         TEXT NOT NULL UNIQUE,     -- stable slug used by request-time resolution (subdomain/path/token mapping)
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active', 'suspended', 'offboarding')),
  db_target   TEXT,                     -- NULL = default pool; else a key into the composition root's pool map
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
