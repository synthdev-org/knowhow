-- indexing/ owns this table (architecture rule 11). Semantics/decision
-- rationale owned by spec-fact-context.md; DDL kept in sync with
-- spec-indexing.md's copy (change both together). This phase writes only
-- `subject_type='chunk'` rows — the fallback carrier, created for every
-- chunk at ingestion time from connector config + document metadata, zero
-- LLM cost (spec-fact-context.md "Where context attaches").
--
-- `fact_supersessions` is deliberately NOT created this phase — it ships
-- with Layer 2's supersession resolution (Phase 5); nothing references
-- `fact_context.id` yet, so no FK dangles.

CREATE TABLE fact_context (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,           -- denormalized from the subject row, not joined
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('proposition', 'link', 'chunk')),
  subject_id    UUID NOT NULL,           -- polymorphic, no FK

  -- organizational scope (multi-valued; 'global' | 'group:<key>' | 'project:<key>')
  scopes        TEXT[] NOT NULL DEFAULT '{global}',
  scope_source  TEXT NOT NULL DEFAULT 'inherited'
                CHECK (scope_source IN ('inherited', 'explicit')),

  -- temporal validity
  asserted_at      TIMESTAMPTZ NOT NULL,   -- when the source stated it (not ingestion time)
  effective_from   TIMESTAMPTZ,            -- NULL = no known start bound
  effective_until  TIMESTAMPTZ,            -- NULL = no known end bound

  -- epistemic status
  epistemic_status TEXT NOT NULL DEFAULT 'stated'
                   CHECK (epistemic_status IN ('stated', 'decided', 'proposed', 'opinion', 'question')),

  -- source authority (1 = authoritative, 2 = standard, 3 = informal; from source config)
  trust_tier    SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier IN (1, 2, 3)),

  -- access/sensitivity (hard filter at query time, always)
  sensitivity   TEXT NOT NULL DEFAULT 'internal'
                CHECK (sensitivity IN ('public', 'internal', 'restricted', 'confidential')),

  -- environment + region (free-form; NULL = applies to all)
  environment   TEXT,
  region        TEXT,

  -- deferred-axis hints only (e.g. recurrence_hint) — nothing here is filtered or ranked on
  extra         JSONB NOT NULL DEFAULT '{}',

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id)  -- one context row per artifact; re-extraction upserts
);

ALTER TABLE fact_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_context FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fact_context
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_fact_context_scopes    ON fact_context USING GIN (scopes);
CREATE INDEX idx_fact_context_effective ON fact_context (effective_from, effective_until);
CREATE INDEX idx_fact_context_asserted  ON fact_context (asserted_at DESC);
CREATE INDEX idx_fact_context_tenant    ON fact_context (tenant_id);
