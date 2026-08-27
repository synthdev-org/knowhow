-- wiki/ owns this table (architecture rule 11). Reproduced from
-- docs/specs/spec-wiki.md's "Data model" / "Structure review". One row per
-- batch-layer rerun observed for a tenant, written by ObserveStructure
-- (nightly RAPTOR/GraphRAG cadence — NOT the quarterly reconciliation one).
-- This table exists because the search/ Inventory port returns only a
-- single CURRENT enumeration and aggregates nothing across reruns
-- (plan-phase-6.md "1. IndexQuery inventory arm..."; spec-wiki.md "Why not
-- read Postgres directly") — the trailing-window history the persistence
-- bar (ReconcileStructure) and the consecutive-stable-run signal
-- (EvaluateGoLiveReadiness) both need has nowhere else to come from.
--
-- Structural bookkeeping only: no synthesized prose, no KB content, no
-- chunks/embeddings — every value here is reconstructable-in-kind from a
-- future Inventory enumeration, upholding the content-never-persisted
-- invariant (guiding principle 4) exactly as the other four tables do.
--
-- UNIQUE (tenant_id, rerun_ref) is the idempotency guarantee
-- ObserveStructure relies on: "re-observing the same rerun overwrites,
-- never duplicates" (plan-phase-6.md "2. wiki schema"; domain/dtos.ts's
-- StructureObservationWrite) — StructureStore.writeObservation implements
-- this as an upsert (INSERT ... ON CONFLICT (tenant_id, rerun_ref) DO
-- UPDATE) against this exact constraint.
--
-- tenant_id: same application-level-reference convention as
-- wiki.tenant_config (see 0001's header comment) — no FK to tenancy.tenant.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY, kept
-- byte-for-byte identical to
-- `tenantIsolationRlsDdl("wiki.structure_observation")` and asserted so by
-- ../rls-ddl.test.ts — see 0001's header comment for the full rationale
-- (same convention, not repeated here).

CREATE TABLE wiki.structure_observation (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  observed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  rerun_ref    TEXT NOT NULL,      -- which RAPTOR/GraphRAG batch-layer rerun this snapshot came from
  groupings    JSONB NOT NULL,     -- each candidate grouping's member-entity-id set (domain/dtos.ts CandidateGrouping[])
  signature    JSONB NOT NULL,     -- sidebar/category tree with page identities, structure-only (domain/dtos.ts StructureTree)
  UNIQUE (tenant_id, rerun_ref)
);

ALTER TABLE wiki.structure_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.structure_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.structure_observation
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- listObservations' own access pattern (StructureStore) — the trailing
-- window read, newest first, that the persistence bar and the go-live gate
-- both compute over.
CREATE INDEX idx_structure_observation_trailing_window
  ON wiki.structure_observation (tenant_id, observed_at DESC);
