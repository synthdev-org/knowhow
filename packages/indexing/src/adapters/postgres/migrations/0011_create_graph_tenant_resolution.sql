-- indexing/ owns these functions (architecture rule 11 — they read only
-- indexing/'s own `documents`/`entities` tables). Layer 4
-- (plan-phase-5.md "Layer 4 — GraphRAG"; adapters/age/age-graph-store.ts).
--
-- JUDGMENT CALL — why this migration exists at all: `GraphStore`'s frozen
-- signature (domain/ports.ts, matching spec-indexing.md's `GraphStore`
-- interface verbatim) carries a `documentId` on `upsertEntities` and an
-- `entityID` on `traverse`, but NO `tenantId` on any of its three methods —
-- unlike every other tenant-scoped write/read in this package, which always
-- threads `tenantID` explicitly (spec-indexing.md "Architecture position":
-- "tenantID is required and threaded, never inferred"). `age-graph-store.ts`
-- documents this gap in full; the mitigation applied there is to RESOLVE
-- tenant_id from the id that IS available (`documentId` / `entityID` — each
-- belongs to exactly one tenant, by `documents`/`entities`' own schema).
--
-- That resolution needs to run BEFORE `app.tenant_id` is known — the exact
-- "resolving X is what yields the tenant" bootstrapping problem
-- `identity/`'s own `resolve_api_key`/`resolve_wiki_ingress` functions solve
-- (packages/identity/src/adapters/postgres/migrations/0001_identity_schema.sql)
-- — so this migration mirrors that established, already-tested pattern
-- verbatim rather than inventing a new one: a narrow `SECURITY DEFINER`
-- function, single-row equality lookup, no broader access than the one
-- column it exists to resolve, `search_path` pinned explicitly inside the
-- function body (never left to inherit the caller's session `search_path`)
-- to close the same search-path-hijack vector identity/'s own comment names.

CREATE OR REPLACE FUNCTION resolve_document_tenant(doc_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  result UUID;
BEGIN
  SELECT tenant_id INTO result FROM documents WHERE id = doc_id;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION resolve_entity_tenant(target_entity_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  result UUID;
BEGIN
  SELECT tenant_id INTO result FROM entities WHERE id = target_entity_id;
  RETURN result;
END;
$$;

-- A THIRD, distinct bootstrapping gap: `GraphStore.detectCommunities()`
-- (domain/ports.ts) takes NO arguments at all — unlike `upsertEntities`/
-- `traverse` above, there is no id to resolve a single tenant from. RAPTOR's
-- own batch job (`BuildRaptorTree`) avoids this problem entirely by taking
-- `tenantID` as an EXTERNAL parameter, threaded in by its own scheduler,
-- which already knows the tenant list from elsewhere — `detectCommunities`'s
-- frozen signature offers no such parameter. `age-graph-store.ts`'s own
-- header comment records this as a genuine, unresolved seam this migration
-- only WORKS AROUND, not fixes: `detectCommunities()` enumerates every
-- tenant with at least one entity itself, via this one narrow function,
-- rather than the more consistent "threaded from outside" shape every other
-- batch job in this package follows.
CREATE OR REPLACE FUNCTION list_entity_tenants()
RETURNS TABLE (tenant_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT DISTINCT e.tenant_id FROM entities e;
END;
$$;

-- REQUIRED GRANTS FOR REAL DEPLOYMENT — NOT APPLIED BY THIS MIGRATION, same
-- deferral and reasoning as identity/'s own migration's "REQUIRED GRANTS"
-- note: this migration runs as the same single (superuser, in local
-- compose/CI) role used throughout this repo's Phase 0/1 bootstrap, so there
-- is no separate least-privilege "graph resolution" role to grant EXECUTE to
-- yet. A real deployment needs a dedicated low-privilege DB role granted
-- EXECUTE on exactly these two functions (and nothing else) before this path
-- is exposed to the AGE adapter running under anything less than superuser.
