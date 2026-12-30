-- indexing/ owns documents (architecture rule 11). plan-memory-groups.md G2 / D1: a document may be visible to one
-- member group. group_id is a bare uuid (no FK: accounts owns accounts."group", rule 11); a deleted group is reverted
-- to private by the application, and an orphaned group_id matches no viewer's set, so it reads as nobody (fail closed).
-- Expand-only: nullable column, widened check; existing rows are untouched. lock_timeout as in 0027.
SET LOCAL lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS group_id UUID NULL;

DO $$
BEGIN
  ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_visibility_check;
  ALTER TABLE documents ADD CONSTRAINT documents_visibility_check CHECK (visibility IN ('org', 'private', 'group')) NOT VALID;
  -- A group belief is ownerless (D6: its audience is the group); only `private` still needs an owner.
  ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_private_has_owner_check;
  ALTER TABLE documents ADD CONSTRAINT documents_private_has_owner_check CHECK (visibility IN ('org', 'group') OR owner_subject IS NOT NULL) NOT VALID;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_group_has_id_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_group_has_id_check CHECK (visibility <> 'group' OR group_id IS NOT NULL) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_group_id_only_if_group_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_group_id_only_if_group_check CHECK (visibility = 'group' OR group_id IS NULL) NOT VALID;
  END IF;
END $$;
ALTER TABLE documents VALIDATE CONSTRAINT documents_visibility_check;
ALTER TABLE documents VALIDATE CONSTRAINT documents_private_has_owner_check;
ALTER TABLE documents VALIDATE CONSTRAINT documents_group_has_id_check;
ALTER TABLE documents VALIDATE CONSTRAINT documents_group_id_only_if_group_check;

CREATE INDEX IF NOT EXISTS idx_documents_tenant_group ON documents (tenant_id, group_id) WHERE group_id IS NOT NULL;
