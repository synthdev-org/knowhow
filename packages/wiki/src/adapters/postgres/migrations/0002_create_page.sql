-- wiki/ owns this table (architecture rule 11). Reproduced from
-- docs/specs/spec-wiki.md's "Data model" and docs/plans/plan-phase-6.md
-- "2. wiki schema — structural bookkeeping ONLY". This is the structure
-- manifest — durable, non-disposable state (guiding principle 4: the ONLY
-- thing wiki/ owns that isn't a safe-to-drop cache).
--
-- tenant_id: same application-level-reference convention as
-- wiki.tenant_config (see 0001's header comment) — no FK to tenancy.tenant.
--
-- member_entity_ids: a plain TEXT[] array, not a join table. JUDGMENT CALL
-- (see this stage's report / domain/dtos.ts's PageRecord doc comment): v1
-- has no query that needs "which page(s) contain entity X" — GetPage only
-- ever needs the forward direction (page -> its members) — so a join table
-- would add a table + FK-shaped join for no query this phase needs. Revisit
-- as a join table only if a real reverse-lookup query surfaces later.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY, kept
-- byte-for-byte identical to `tenantIsolationRlsDdl("wiki.page")` and
-- asserted so by ../rls-ddl.test.ts — see 0001's header comment for the
-- full rationale (same convention, not repeated here).

CREATE TABLE wiki.page (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- durable page identity (FR3)
  tenant_id          UUID NOT NULL,                                -- see header comment
  slug               TEXT NOT NULL,
  title              TEXT NOT NULL,
  kind               TEXT NOT NULL
                     CHECK (kind IN ('entity', 'cluster', 'source_hierarchy', 'hub', 'front_door')),
  member_entity_ids  TEXT[] NOT NULL DEFAULT '{}',                 -- empty for front_door; the split's children for hub
  sidebar_path       TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'draft')),
  origin             TEXT NOT NULL DEFAULT 'reconciled' CHECK (origin IN ('reconciled', 'manual')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);

ALTER TABLE wiki.page ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.page FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.page
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- FR12 / plan-phase-6.md "5a. Go-live readiness gate + front_door creation":
-- exactly one front_door page per tenant, "created... exactly once, at
-- activation, is what makes it a singleton". Enforced at the DB level (a
-- partial unique index), not just an app-level check, so a concurrent
-- second EvaluateGoLiveReadiness activation cannot create a duplicate even
-- under a race — StructureStore.activateTenant relies on this constraint.
CREATE UNIQUE INDEX idx_page_one_front_door_per_tenant
  ON wiki.page (tenant_id)
  WHERE kind = 'front_door';

CREATE INDEX idx_page_tenant_sidebar ON wiki.page (tenant_id, sidebar_path);
CREATE INDEX idx_page_tenant_kind    ON wiki.page (tenant_id, kind);
