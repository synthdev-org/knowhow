-- Sourced rules (docs/plans/plan-conventions-sourced-rules.md "Persistence"; Phase 3). conventions/ owns this table (architecture rule 11): one row per
-- quoted rule per profile, holding the VERBATIM quote, its source, the verifier's evidence and the admin's decision. Additive: leaving it in place on a
-- rollback is harmless, and a rejected/suspended row is never deleted by regeneration so suppression survives.
-- Tenant-scoped with tenancy/'s canonical RLS template; the section at the end is byte-for-byte tenantIsolationRlsDdl('convention_rule')
-- (drift-guarded by rls-ddl.test.ts). No FK to tenancy.tenant (rule 11).

CREATE TABLE convention_rule (
  tenant_id           UUID NOT NULL,
  -- the profile document's source_id, 'conventions:<repo>:<branch>'
  profile_id          TEXT NOT NULL,
  rule_id             TEXT NOT NULL,
  text                TEXT NOT NULL CHECK (char_length(text) <= 300),
  path                TEXT NOT NULL,
  start_line          INT NOT NULL,
  end_line            INT NOT NULL,
  source_class        TEXT NOT NULL
                      CHECK (source_class IN ('dep-cruiser','eslint','biome','tsconfig','ci','hooks','scripts','agent-doc','contributor-doc','adr')),
  unit_kind           TEXT NOT NULL CHECK (unit_kind IN ('sentence','setting','command')),
  modal               TEXT CHECK (modal IN ('must','should')),
  enforcement         TEXT NOT NULL CHECK (enforcement IN ('enforced','documented')),
  heading_path        TEXT NOT NULL DEFAULT '',
  gate_links          JSONB NOT NULL DEFAULT '[]',
  evidence            JSONB NOT NULL DEFAULT '[]',
  also_in             JSONB NOT NULL DEFAULT '[]',
  status              TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','suspended','stale')),
  status_before_stale TEXT CHECK (status_before_stale IN ('pending','approved')),
  source_hash         TEXT NOT NULL,
  line_hash           TEXT NOT NULL,
  first_seen_at       TIMESTAMPTZ NOT NULL,
  last_verified_at    TIMESTAMPTZ NOT NULL,
  decided_by          TEXT,
  decided_at          TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, profile_id, rule_id)
);

CREATE INDEX idx_convention_rule_status ON convention_rule (tenant_id, profile_id, status);

-- The last rendered document WITHOUT the rules section (a decision recomposes from it), and the "republish owed" marker. Nullable/defaulted: flag off never writes them.
ALTER TABLE convention_run ADD COLUMN IF NOT EXISTS base_content TEXT;
ALTER TABLE convention_run ADD COLUMN IF NOT EXISTS rules_dirty BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE convention_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE convention_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON convention_rule
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
