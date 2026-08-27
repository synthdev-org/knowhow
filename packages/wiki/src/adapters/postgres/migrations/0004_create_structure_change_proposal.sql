-- wiki/ owns this table (architecture rule 11). Reproduced from
-- docs/specs/spec-wiki.md's "Data model" / "Structure review". The in-app
-- replacement for "open a PR against knowhow-wiki" (spec-wiki.md) — a
-- pending row a maintainer lists and acts on through a plain admin action
-- (FR9; OQ5 resolved: no rendered review UI in v1). `diff` carries the
-- shallow-page and overload reviewer-rubric diagnostic signals alongside
-- the entity-overlap change itself (see domain/dtos.ts's StructureDiff /
-- StructureDiffEntry for this stage's chosen plain-data shape for that
-- JSONB value).
--
-- tenant_id: same application-level-reference convention as
-- wiki.tenant_config (see 0001's header comment) — no FK to tenancy.tenant.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY, kept
-- byte-for-byte identical to
-- `tenantIsolationRlsDdl("wiki.structure_change_proposal")` and asserted so
-- by ../rls-ddl.test.ts — see 0001's header comment for the full rationale
-- (same convention, not repeated here).

CREATE TABLE wiki.structure_change_proposal (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  diff         JSONB NOT NULL,
  proposed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by  TEXT,
  reviewed_at  TIMESTAMPTZ
);

ALTER TABLE wiki.structure_change_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.structure_change_proposal FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.structure_change_proposal
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- listPendingProposals' own access pattern (StructureStore) — an admin
-- action lists exactly this set (FR9).
CREATE INDEX idx_structure_change_proposal_pending
  ON wiki.structure_change_proposal (tenant_id, proposed_at DESC)
  WHERE status = 'pending';
