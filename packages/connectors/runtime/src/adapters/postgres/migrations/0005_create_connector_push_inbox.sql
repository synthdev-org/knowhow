-- connectors/runtime/ owns this table (architecture rule 11 — one module,
-- one data owner), the durable half of the kernel's at-least-once promise
-- for PUSH ingestion, reproduced verbatim from
-- spec-webhook-connector.md's "Durable inbox — what `202` means" SQL block.
-- `connectors/webhook` (a later phase) never writes to it directly — it
-- reaches this table only through `IngestPushEvent`'s port (rule 7).
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY — same
-- ENABLE/FORCE shape and the same `tenant_isolation` policy name as
-- `connector_sync_state` (migration 0001) and every other tenant-owning
-- table in this repo (packages/tenancy/src/adapters/postgres/rls-template.ts's
-- `tenantIsolationRlsDdl()`/`TENANT_ISOLATION_POLICY_NAME`). Kept
-- byte-for-byte identical to what `tenantIsolationRlsDdl("connector_push_inbox")`
-- produces; push-inbox-rls-ddl.test.ts asserts that equality directly against
-- the exported helper, mirroring rls-ddl.test.ts's own drift guard for
-- `connector_sync_state`.
--
-- `FORCE` is required, not optional — see migration 0001's own comment for
-- why (Postgres exempts the table owner from RLS by default; `pnpm run
-- lint:schema` asserts every tenant_id table has FORCE RLS).
--
-- No "parked" boolean column — a row that crosses
-- TRANSIENT_FAILURE_QUARANTINE_CEILING is "parked" by setting next_attempt_at
-- to a fixed far-future sentinel (domain/push-inbox-store.ts's
-- PARKED_NEXT_ATTEMPT_AT), never by an extra column outside this schema
-- (kept exact per the spec's own SQL block).

CREATE TABLE connector_push_inbox (
  tenant_id       UUID NOT NULL,                  -- +RLS, verbatim per spec-tenancy.md
  id              UUID NOT NULL DEFAULT gen_random_uuid(),
  source          TEXT NOT NULL,                  -- 'webhook' today; any future push producer
  container_ref   TEXT NOT NULL,                  -- webhook_container id (opaque to the runtime)
  event           JSONB NOT NULL,                 -- the mapped SyncEvent — already normalized
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE connector_push_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_push_inbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_push_inbox
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- Serves claimDue's "(tenant, container_ref) rows due at-or-before now,
-- ordered by received_at" query directly.
CREATE INDEX idx_connector_push_inbox_due
  ON connector_push_inbox (tenant_id, container_ref, next_attempt_at, received_at);

-- Serves listPendingContainerRefs' cross-tenant "distinct (tenant,
-- container_ref) pairs with any row" scan (domain/push-inbox-store.ts's doc
-- comment on that method — deliberately unscoped, see there for the RLS
-- caveat this index does not itself resolve).
CREATE INDEX idx_connector_push_inbox_container_ref
  ON connector_push_inbox (container_ref, tenant_id);
