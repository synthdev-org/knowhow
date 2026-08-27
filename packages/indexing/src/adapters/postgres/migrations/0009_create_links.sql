-- indexing/ owns this table (architecture rule 11). Layer 4
-- (plan-phase-5.md "Layer 4 — GraphRAG"; spec-fact-context.md amendment 2).
-- A link IS a claim ("service A calls service B") and gets a `fact_context`
-- row (`subject_type = 'link'`, `subject_id = links.id`) — the mirror image
-- of `entities` (0008), which get none. This is exactly why `links` has a
-- surrogate UUID PK rather than a composite natural key: `fact_context`'s
-- polymorphic `subject_id` needs a single stable id to reference.
--
-- `from_type`/`to_type` are plain TEXT, not a CHECK/FK restricted to
-- `entities` alone — mirrors `fact_context.subject_type`'s own polymorphic,
-- no-FK convention (0004_create_fact_context.sql). Layer 4's only producer
-- (`extractEntities`) always writes `from_type = to_type = 'entity'` today,
-- but a future producer linking e.g. a chunk to an entity needs no
-- migration to this table.
--
-- Relational `links` is the SOURCE OF TRUTH; the AGE `kb_graph` mirrors each
-- row as a `:RELATES` edge (adapters/age/) — a derived index, never
-- authoritative (spec-indexing.md "Apache AGE graph").

CREATE TABLE links (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  from_type   TEXT NOT NULL,
  from_id     UUID NOT NULL,
  to_type     TEXT NOT NULL,
  to_id       UUID NOT NULL,
  rel         TEXT NOT NULL,
  weight      REAL NOT NULL DEFAULT 1,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, from_type, from_id, to_type, to_id, rel)
);

ALTER TABLE links ENABLE ROW LEVEL SECURITY;
ALTER TABLE links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON links
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_links_tenant ON links (tenant_id);
-- Backs both directions of neighbor lookup (IndexQuery.neighbors' depth-1
-- relational arm, a later stage) — a relationship is undirected for
-- traversal purposes even though from/to is recorded.
CREATE INDEX idx_links_from   ON links (tenant_id, from_type, from_id);
CREATE INDEX idx_links_to     ON links (tenant_id, to_type, to_id);
