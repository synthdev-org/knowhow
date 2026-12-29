-- accounts.group + accounts.group_member: member groups for the `group` note visibility
-- (docs/plans/plan-memory-groups.md G1, D1; spec-shared-memory.md "Phase G decisions").
-- Nothing reads these tables yet (the viewer predicate lands in G2), so this phase has no leak surface.
--
-- Same-tenant guarantees are structural: both foreign keys carry tenant_id, so a membership can only join a group and a user
-- of ONE tenant. Group ids are never reused (uuid), and the name is not an identity (a deleted-then-recreated name is a new id).
-- Deleting a group cascades to its membership rows; the group row's own notes revert to private in indexing (G3), not here.
--
-- Additive only: the previous image ignores the tables and the unique constraint.
-- The unique constraint needs a lock on accounts.user (and builds an index): bounded wait, as in indexing 0020/0027.
SET LOCAL lock_timeout = '5s';

ALTER TABLE accounts.user ADD CONSTRAINT user_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE accounts."group" (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
  name         accounts.citext NOT NULL,
  source       TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'directory')),
  external_id  TEXT,
  created_by   UUID REFERENCES accounts.user(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT group_tenant_name_key UNIQUE (tenant_id, name),
  CONSTRAINT group_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT group_name_length_check CHECK (char_length(name::text) BETWEEN 1 AND 80),
  CONSTRAINT group_directory_has_external_id_check CHECK (source <> 'directory' OR external_id IS NOT NULL)
);
ALTER TABLE accounts."group" ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts."group" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts."group"
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.group_member (
  group_id   UUID NOT NULL,
  tenant_id  UUID NOT NULL,
  user_id    UUID NOT NULL,
  source     TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'directory')),
  synced_at  TIMESTAMPTZ,
  added_by   UUID,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES accounts."group"(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES accounts.user(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE accounts.group_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.group_member FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.group_member
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

-- The per-request lookup (MemberGroupLookup, G2) is one keyed read on (tenant_id, user_id).
CREATE INDEX group_member_tenant_user_idx ON accounts.group_member (tenant_id, user_id);
