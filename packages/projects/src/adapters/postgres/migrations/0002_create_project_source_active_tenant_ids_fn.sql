-- Cross-tenant read for the connector runtime's per-refresh "which tenants have a project source that should be syncing"
-- step (ListActiveProjectSources). `project` / `project_source` are FORCE ROW LEVEL SECURITY keyed on
-- `app.tenant_id`, which deliberately blocks a query that must see every tenant at once. A SECURITY DEFINER function is
-- the reconciliation, as in wiki.confluence_export_config_active_tenant_ids (wiki migration 0008): it returns tenant
-- ids only, never rows, and each tenant's sources are then read through the normal RLS-scoped store.
--
-- SECURITY: search_path is pinned, so a caller cannot shadow an unqualified reference with its own object and have it
-- run with the owner's privileges.
CREATE OR REPLACE FUNCTION project_source_active_tenant_ids()
RETURNS TABLE (tenant_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT DISTINCT s.tenant_id
    FROM public.project_source s
    JOIN public.project p ON p.tenant_id = s.tenant_id AND p.id = s.project_id
    WHERE s.status = 'active' AND p.status = 'active';
END;
$$;
