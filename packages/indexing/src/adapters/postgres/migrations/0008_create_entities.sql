-- indexing/ owns this table (architecture rule 11). Layer 4
-- (plan-phase-5.md "Layer 4 — GraphRAG"; spec-indexing.md "Data model").
-- An entity is a REFERENT, not a claim — it gets NO fact_context row
-- (spec-fact-context.md "Where context attaches": "Entities themselves do
-- not get context rows — the claims about it live on its links and
-- propositions"). This is the mirror image of `links` (0009_create_links.sql),
-- where every row IS a claim and does get one.
--
-- This relational copy is the SOURCE OF TRUTH and migration fallback; the
-- Apache AGE `kb_graph` property graph (adapters/age/) mirrors it as a
-- DERIVED index for fast multi-hop traversal only — "do not treat AGE as
-- the sole source of truth" (spec-indexing.md "Apache AGE graph").
--
-- `source`/`source_id` are nullable: `GraphStore.upsertEntities`'s frozen
-- input shape (domain/ports.ts) carries only `{ type, name }` per entity, no
-- per-entity provenance fields yet — see adapters/age/age-graph-store.ts's
-- header comment for the full judgment-call writeup.
--
-- `UNIQUE (tenant_id, type, name)` is the entity-resolution key: extraction
-- runs are idempotent/mergeable by construction — re-extracting the same
-- named entity from a different chunk/document upserts the same row rather
-- than duplicating it, which is exactly what lets one entity be referenced
-- from many documents.

CREATE TABLE entities (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('person', 'service', 'symbol', 'concept', 'file')),
  name        TEXT NOT NULL,
  source      TEXT,                      -- optional provenance (e.g. connector source); nullable
  source_id   TEXT,                      -- optional provenance id within `source`; nullable
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, type, name)
);

ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE entities FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON entities
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_entities_tenant ON entities (tenant_id);
