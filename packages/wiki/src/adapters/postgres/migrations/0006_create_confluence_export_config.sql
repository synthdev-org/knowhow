-- wiki/ owns this table exclusively (architecture rule 11 — one module, one
-- data owner). docs/plans/plan-complete-wiki.md Phase 4: per-tenant,
-- admin-managed configuration for the batch Confluence export destination
-- (docs/specs/spec-wiki.md Open Question 10, resolved by that plan's own
-- "Decided just now" section — Confluence is the one concrete export target
-- built).
--
-- Singleton-per-tenant shape, byte-for-byte the same convention
-- 0001_create_tenant_config.sql's own header comment documents: tenant_id
-- doubles as the primary key (exactly one Confluence export config per
-- tenant), and is an APPLICATION-LEVEL reference to tenancy.tenant.id, never
-- a DB foreign key, for the same cross-db_target reason that file's header
-- comment gives.
--
-- api_token_ciphertext is NOT NULL: unlike webhook_container's optional HMAC
-- signing secret (a container is meaningfully usable with no secret
-- configured — verification just stays skipped), a Confluence export config
-- row is never useful without SOME credential to authenticate writes with,
-- so the column never holds an absent value. This is why
-- `ConfluenceExportConfigAdmin.update`'s `clearApiToken: true` (domain/
-- confluence-export-config.ts) cannot NULL this column the way
-- `clearSigningSecret` nulls webhook_container's own nullable column —
-- "clearing" here means "force status back to 'disabled'" (this table's own
-- CHECK constraint on `status`), leaving whatever ciphertext bytes are
-- already stored in place but unused by any export run while disabled; see
-- that port's own doc comment for the full reasoning.
--
-- export_claimed_at is a lease column for the concurrency guard the CLI
-- manual-trigger path and the export scheduler will share
-- (docs/plans/plan-complete-wiki.md Phase 5) — added here, unused until
-- Phase 5, purely so a second migration doesn't need to touch this same
-- table again just to add one more operational-state column.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()` / `TENANT_ISOLATION_POLICY_NAME`), asserted the
-- same way ../rls-ddl.test.ts already asserts every other wiki table.

CREATE TABLE wiki.confluence_export_config (
  tenant_id             UUID PRIMARY KEY,     -- application-level reference to tenancy.tenant.id — see header comment
  base_url              TEXT NOT NULL,
  space_key             TEXT NOT NULL,
  root_page_id          TEXT NOT NULL,
  api_token_ciphertext  BYTEA NOT NULL,
  status                TEXT NOT NULL DEFAULT 'disabled'
                         CHECK (status IN ('active', 'disabled')),
  last_export_at        TIMESTAMPTZ NULL,
  last_export_error     TEXT NULL,
  export_claimed_at     TIMESTAMPTZ NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE wiki.confluence_export_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.confluence_export_config FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.confluence_export_config
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
