-- connectors/runtime/ owns this table (architecture rule 11 — one module,
-- one data owner), the durable half of the kernel's manifest-reconciliation
-- design (docs/plans/plan-webhook-completion.md Phase 3;
-- spec-webhook-connector.md decision log #5). A structural sibling of
-- connector_push_inbox (migration 0005) — same RLS shape, same two index
-- purposes — with two deliberate divergences: `quarantined` is a real
-- boolean column (push-inbox has no such column, only a far-future
-- next_attempt_at sentinel — see push-inbox-store.ts's PARKED_NEXT_ATTEMPT_AT
-- doc comment for why; this table's own domain layer sets BOTH the sentinel
-- and this column, belt-and-suspenders, rather than picking one), and a
-- `UNIQUE (tenant_id, container_ref)` constraint that makes `enqueue` an
-- UPSERT instead of a plain insert — a manifest declaration supersedes any
-- prior undelivered one for the same container, bounding this table to at
-- most one row per (tenant, container) at any time (closes an unbounded-
-- row-growth vector a plain-insert design would otherwise have from repeated
-- manifest POSTs against the same container).
--
-- `connectors/webhook` (a later phase) never writes to it directly — it
-- reaches this table only through `EnqueueManifestReconciliation`'s port
-- (rule 7).
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name every other
-- tenant-owning table in this repo uses
-- (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()`/`TENANT_ISOLATION_POLICY_NAME`). Kept
-- byte-for-byte identical to what
-- `tenantIsolationRlsDdl("connector_manifest_reconciliation")` produces;
-- manifest-reconciliation-rls-ddl.test.ts asserts that equality directly
-- against the exported helper, mirroring push-inbox-rls-ddl.test.ts's own
-- drift guard for connector_push_inbox.
--
-- `FORCE` is required, not optional — see migration 0001's own comment for
-- why (Postgres exempts the table owner from RLS by default; `pnpm run
-- lint:schema` asserts every tenant_id table has FORCE RLS).

CREATE TABLE connector_manifest_reconciliation (
  tenant_id       UUID NOT NULL,                  -- +RLS, verbatim per spec-tenancy.md
  id              UUID NOT NULL DEFAULT gen_random_uuid(),
  source          TEXT NOT NULL,           -- 'webhook' today
  container_ref   TEXT NOT NULL,           -- webhook_container id, opaque to the runtime
  live_source_ids JSONB NOT NULL,          -- the manifest's declared complete live set (bare,
                                            -- unqualified source ids)
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  quarantined     BOOLEAN NOT NULL DEFAULT false,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, container_ref)        -- enforces the upsert-on-enqueue design: at most
                                            -- one row per container, at any time
);

ALTER TABLE connector_manifest_reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_manifest_reconciliation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_manifest_reconciliation
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Serves claimDue's "(tenant, container_ref) rows due at-or-before now,
-- ordered by received_at" query directly — mirrors
-- idx_connector_push_inbox_due.
CREATE INDEX idx_connector_manifest_reconciliation_due
  ON connector_manifest_reconciliation (tenant_id, container_ref, next_attempt_at, received_at);

-- Serves listPendingContainerRefs' unscoped cross-tenant scan, mirroring
-- idx_connector_push_inbox_container_ref (deliberately unscoped — see
-- domain/manifest-reconciliation-store.ts's doc comment on that method for
-- the RLS/role caveat this index does not itself resolve).
CREATE INDEX idx_connector_manifest_reconciliation_container_ref
  ON connector_manifest_reconciliation (container_ref, tenant_id);
