-- indexing/ owns this table (architecture rule 11) — one row per container the
-- resolution job has successfully completed at least once for. A run only
-- re-parses files whose documents.updated_at is newer than resolved_as_of,
-- plus any file that had an unresolved import last run (its target may now
-- exist). Absence of a row means "never run for this container" — full pass.
CREATE TABLE code_resolution_cursor (
  tenant_id       UUID NOT NULL,
  repo            TEXT NOT NULL,
  branch          TEXT NOT NULL,
  resolved_as_of  TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repo, branch)
);

ALTER TABLE code_resolution_cursor ENABLE ROW LEVEL SECURITY;
ALTER TABLE code_resolution_cursor FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON code_resolution_cursor
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
