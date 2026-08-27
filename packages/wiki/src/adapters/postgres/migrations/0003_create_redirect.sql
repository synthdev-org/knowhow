-- wiki/ owns this table (architecture rule 11). Reproduced from
-- docs/specs/spec-wiki.md's "Data model" / "Redirects". Looked up before any
-- 404 on an unmatched path (FR6) — keyed on (tenant_id, old_slug), per
-- spec-wiki.md: "Looked up (wiki.redirect, keyed on tenant_id, old_slug)
-- before returning 404 on any unmatched path." The only writer is
-- ApproveStructureChange, in the SAME transaction that retires a slug
-- (StructureStore.approveStructureChange) — never best-effort, never a
-- separate step.
--
-- tenant_id: same application-level-reference convention as
-- wiki.tenant_config (see 0001's header comment) — no FK to tenancy.tenant.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY, kept
-- byte-for-byte identical to `tenantIsolationRlsDdl("wiki.redirect")` and
-- asserted so by ../rls-ddl.test.ts — see 0001's header comment for the
-- full rationale (same convention, not repeated here).

CREATE TABLE wiki.redirect (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  old_slug    TEXT NOT NULL,
  new_slug    TEXT NOT NULL,
  retired_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, old_slug)
);

ALTER TABLE wiki.redirect ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.redirect FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.redirect
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
