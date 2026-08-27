-- indexing/ owns this table (architecture rule 11). Layer 2's in-text
-- supersession resolution (plan-phase-5.md "Layer 2 — Propositions";
-- spec-fact-context.md axis 2; spec-indexing.md "Data model"). Explicit
-- many-to-many edge between `fact_context` rows — a fact can supersede
-- several prior facts and be superseded by several. `detected_by = 'in_text'`
-- is the only writer this phase; `'reconciliation'` ships with the future
-- reconciliation job (spec-reconciliation.md, not yet written) — the table
-- exists now so both writers share one shape.

CREATE TABLE fact_supersessions (
  tenant_id      UUID NOT NULL,          -- denormalized from the superseding_id's fact_context row
  superseding_id UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  superseded_id  UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  detected_by    TEXT NOT NULL CHECK (detected_by IN ('in_text', 'reconciliation')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (superseding_id, superseded_id)
);

ALTER TABLE fact_supersessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_supersessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fact_supersessions
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_fact_supersessions_superseded ON fact_supersessions (superseded_id);
CREATE INDEX idx_fact_supersessions_tenant      ON fact_supersessions (tenant_id);
