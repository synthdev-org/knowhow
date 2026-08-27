-- indexing/ owns this table (architecture rule 11). Layer 4
-- (plan-phase-5.md "Layer 4 — GraphRAG"; spec-indexing.md "Data model").
-- One row per Leiden-detected community, any level (0 = leaf, increasing =
-- broader — same convention as `summaries.level`, 0007). `community_id` is
-- the algorithm-assigned grouping identifier (opaque, regenerated on every
-- `DetectCommunities` re-run — "not incremental; safe to re-run repeatedly",
-- spec-indexing.md Layer 4), distinct from this table's own surrogate `id`
-- PK, which is the durable row identity (e.g. what `embeddings.source_id`
-- references once a community is embedded).
--
-- No `fact_context` row — like `summaries` (0007), a community aggregates
-- many entities/facts; `metadata` MUST still record the max member
-- sensitivity across constituent entities' own claims, the same rule
-- `summaries.metadata` and `BuildRaptorTree` already follow
-- (spec-indexing.md "Retrieval interplay") — read by a later stage's
-- `PgIndexQuery.searchCandidates` `community` arm as the only hard filter at
-- this granularity.

CREATE TABLE communities (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  level         INT  NOT NULL,             -- 0 = leaf, increasing = broader
  community_id  TEXT NOT NULL,             -- Leiden-assigned grouping identifier (opaque, re-run != stable)
  title         TEXT,
  content       TEXT NOT NULL,             -- LLM-generated community summary (Enricher.summarizeCommunity)
  entity_ids    UUID[] NOT NULL,
  metadata      JSONB NOT NULL DEFAULT '{}',  -- incl. max member sensitivity (see Retrieval interplay)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE communities ENABLE ROW LEVEL SECURITY;
ALTER TABLE communities FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON communities
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_communities_tenant       ON communities (tenant_id);
CREATE INDEX idx_communities_tenant_level ON communities (tenant_id, level);
