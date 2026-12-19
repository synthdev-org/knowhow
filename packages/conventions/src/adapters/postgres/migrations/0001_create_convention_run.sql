-- conventions/ owns exactly this table (architecture rule 11): one row per profiled container, holding run state, the
-- last published document (so a sensitivity re-stamp needs no re-analysis), the persisted missing-cycle counters (a
-- restart must not reset them), the run epoch PurgeProfiles bumps, and lease / budget columns later phases fill in.
--
-- Tenant-scoped with tenancy/'s canonical RLS template (ENABLE + FORCE + tenant_isolation); the section at the end is
-- byte-for-byte tenantIsolationRlsDdl('convention_run') (drift-guarded by rls-ddl.test.ts). Pinned to db_target-routed
-- pools via tenancy/'s TenantResolver. No FK to tenancy.tenant (rule 11). Additive: a rollback leaves it in place.

CREATE TABLE convention_run (
  tenant_id               UUID NOT NULL,
  -- the profile document's source_id, 'conventions:<repo>:<branch>'
  profile_id              TEXT NOT NULL,
  repo                    TEXT NOT NULL,
  branch                  TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'unpublished'
                          CHECK (status IN ('published','unpublished','removed','purged','running','failed')),
  content_fingerprint     TEXT,
  sensitivity             TEXT CHECK (sensitivity IN ('public','internal','restricted','confidential')),
  sensitivity_fingerprint TEXT,
  title                   TEXT,
  content                 TEXT,
  published_at            TIMESTAMPTZ,
  missing_cycles          INT NOT NULL DEFAULT 0,
  empty_listing_cycles    INT NOT NULL DEFAULT 0,
  epoch                   BIGINT NOT NULL DEFAULT 0,
  lease_expires_at        TIMESTAMPTZ,
  heartbeat_at            TIMESTAMPTZ,
  started_at              TIMESTAMPTZ,
  finished_at             TIMESTAMPTZ,
  tokens_estimated        BIGINT NOT NULL DEFAULT 0,
  outcome                 TEXT,
  last_checked_at         TIMESTAMPTZ,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, profile_id)
);

-- The per-tenant daily token cap sums tokens_estimated over a UTC day (Phase 4).
CREATE INDEX idx_convention_run_started ON convention_run (tenant_id, started_at);

ALTER TABLE convention_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE convention_run FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON convention_run
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
