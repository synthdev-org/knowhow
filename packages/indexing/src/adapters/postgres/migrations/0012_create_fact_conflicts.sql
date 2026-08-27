-- indexing/ owns this table (architecture rule 11), same as fact_supersessions
-- (0006). An audit log of every ConflictJudge resolution reconciliation/'s
-- sweep produces -- not only unresolved flags, every disposition -- so
-- accounts/'s admin revert use case (ConflictAdmin) has one table to act on
-- (spec-reconciliation.md, decided/implemented; spec-indexing.md's "Fact
-- context" section, "Conflict audit log"). Written only via indexing/app's
-- ReconciliationSource.flagConflict/recordSupersession/narrowFactScope
-- (reconciliation/ is the caller) and ConflictAdmin.dismissConflict/
-- revertResolution (accounts/ is the caller) -- fact_conflicts itself is
-- owned by indexing/, never written to directly by either caller.

CREATE TABLE fact_conflicts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,          -- +RLS, same pattern as fact_supersessions
  fact_a_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  fact_b_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  disposition     TEXT NOT NULL
                  CHECK (disposition IN ('supersede', 'split_scope', 'unresolved')),
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'dismissed', 'reverted')),
  reasoning       TEXT NOT NULL,          -- ConflictJudge's audit-trail output, verbatim
  previous_scopes JSONB,                  -- disposition = 'split_scope' only: snapshot of the
                                           -- narrowed fact's scopes before narrowing, for revert
  admin_note      TEXT,                   -- admin-supplied, set on dismiss or revert
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,            -- set when status leaves 'active'
  -- 'unresolved' rows may move active -> dismissed; 'supersede'/'split_scope' rows may move
  -- active -> reverted; the cross combination (e.g. dismissing a supersede row) is invalid and
  -- rejected in code by DismissConflict/RevertResolution, not by a CHECK (keeps the constraint
  -- simple; the two use cases already gate on disposition per decision 7).
  CHECK (fact_a_id < fact_b_id)           -- canonical ordering; one row per unordered pair
);

ALTER TABLE fact_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_conflicts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fact_conflicts
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_fact_conflicts_tenant  ON fact_conflicts (tenant_id);
CREATE INDEX idx_fact_conflicts_fact_a  ON fact_conflicts (fact_a_id);
CREATE INDEX idx_fact_conflicts_fact_b  ON fact_conflicts (fact_b_id);
CREATE INDEX idx_fact_conflicts_active_unresolved ON fact_conflicts (status)
  WHERE status = 'active' AND disposition = 'unresolved';
