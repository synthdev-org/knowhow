-- Cross-tenant read for the Confluence export scheduler's own per-tick "list
-- every tenant with status = 'active'" step (`ConfluenceExportConfigStore.
-- listActiveTenantIds`, domain/confluence-export-config.ts's own doc
-- comment). `wiki.confluence_export_config` (0006_create_confluence_export_
-- config.sql) is FORCE ROW LEVEL SECURITY with a `tenant_isolation` policy
-- keyed on `current_setting('app.tenant_id')` — a legitimate query that must
-- see across ALL tenants at once (not a tenant-scoped request under a known
-- `SET LOCAL app.tenant_id`) is exactly the case that policy deliberately
-- blocks for any ordinary connection, table-owner included. A SECURITY
-- DEFINER function is the reconciliation — the same pattern
-- identity.resolve_api_key (packages/identity/src/adapters/postgres/
-- migrations/0001_identity_schema.sql) and licensing.tenant_ids_with_state
-- (packages/licensing/src/adapters/postgres/migrations/
-- 0002_create_tenant_state.sql) already establish for this identical
-- situation: bypass RLS via function-owner privilege rather than via the
-- caller's own row access.
--
-- SECURITY: `SET search_path` is fixed explicitly (`wiki, pg_catalog`)
-- rather than left to inherit the caller's session search_path — an
-- unqualified SECURITY DEFINER function is a classic Postgres
-- search-path-hijack vector (a caller who can create objects earlier in
-- their own search_path could otherwise shadow an unqualified reference
-- inside the function and have it execute with the function owner's
-- privileges).
CREATE OR REPLACE FUNCTION wiki.confluence_export_config_active_tenant_ids()
RETURNS TABLE (tenant_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wiki, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT c.tenant_id FROM wiki.confluence_export_config c WHERE c.status = 'active';
END;
$$;
