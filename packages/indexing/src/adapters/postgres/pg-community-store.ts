// Postgres-backed `CommunityStore` implementation (architecture rule 3 —
// domain defines `CommunityStore`, this adapter package provides
// `PgCommunityStore`). DetectCommunities' (Layer 4, app/detect-communities.ts)
// own store, mirroring `PgRaptorStore`'s role for `BuildRaptorTree`: the SAME
// (pool map, TenantResolver) resolve-then-acquire pattern every Postgres
// adapter in this package uses (tenant-scoped.ts), and the SAME
// `insertEmbeddingRow` helper `PgDocumentStore`/`PgVectorStore`/`PgRaptorStore`
// already share (embedding-row.ts) so a community's own embeddings row lands
// via the exact same INSERT the rest of the schema uses.
//
// `resolveEntityTenant` is the one method that does NOT go through
// `withTenantScopedConnection` — by construction, resolving an entity's
// tenant is what happens BEFORE any tenant context is known (the same
// bootstrapping shape `AgeGraphStore`'s own private `resolveEntityTenant`
// method uses against the SAME `resolve_entity_tenant` SQL function,
// migrations/0011 — called here from a separate adapter file, not by
// reaching into that class's internals, per architecture rule 5). It runs
// against `pools.default` directly, exactly like that method and
// `list_entity_tenants()`'s own callers.

import type { TenantResolver } from "@knowhow/tenancy";

import type { Sensitivity } from "../../domain/dtos.js";
import type { CommunityStore, CommunityWrite, EntityDescriptor } from "../../domain/community-store.js";
import { insertEmbeddingRow } from "./embedding-row.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const RESOLVE_ENTITY_TENANT_SQL = `SELECT resolve_entity_tenant($1::uuid) AS tenant_id`;

const SELECT_ENTITIES_SQL = `
  SELECT id, type, name FROM entities WHERE tenant_id = $1 AND id = ANY($2::uuid[])
`;

// An entity is excluded if ANY flagged document ever contributed it (entity_documents,
// migrations/0024). Set-based (review pass 2 #7): start from the tenant's flagged document ids (partial
// index idx_documents_llm_disabled), join entity_documents. A document that no longer exists is covered by
// the write-time flag copy on the entity_documents row (intentional fail-closed: the entity content is
// already in the graph). The legacy last-writer `lastSeenDocumentId` stamp is consulted ONLY for entities
// with no entity_documents rows (written before 0024); it is cast to uuid only when it matches the uuid
// shape (CASE), so a malformed value yields NULL, never an error.
const SELECT_POLICY_EXCLUDED_ENTITY_IDS_SQL = `
  WITH flagged AS (
    SELECT id FROM documents WHERE tenant_id = $1 AND (llm_enrichment = false OR visibility IN ('private', 'group'))
  )
  SELECT e.id
  FROM entities e
  WHERE e.tenant_id = $1
    AND e.id = ANY($2::uuid[])
    AND (
      e.id IN (
        SELECT ed.entity_id FROM flagged f
        JOIN entity_documents ed ON ed.tenant_id = $1 AND ed.document_id = f.id
        WHERE ed.entity_id = ANY($2::uuid[])
      )
      OR e.id IN (
        SELECT ed.entity_id FROM entity_documents ed
        WHERE ed.tenant_id = $1 AND ed.entity_id = ANY($2::uuid[]) AND ed.llm_enrichment = false
          AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.tenant_id = ed.tenant_id AND d.id = ed.document_id)
      )
      OR (
        NOT EXISTS (SELECT 1 FROM entity_documents ed WHERE ed.tenant_id = e.tenant_id AND ed.entity_id = e.id)
        AND (CASE WHEN e.metadata->>'lastSeenDocumentId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN (e.metadata->>'lastSeenDocumentId')::uuid END) IN (SELECT id FROM flagged)
      )
    )
`;

const SELECT_LINK_SENSITIVITIES_SQL = `
  SELECT fc.sensitivity
  FROM links l
  JOIN fact_context fc ON fc.subject_type = 'link' AND fc.subject_id = l.id AND fc.tenant_id = l.tenant_id
  WHERE l.tenant_id = $1
    AND (
      (l.from_type = 'entity' AND l.from_id = ANY($2::uuid[]))
      OR (l.to_type = 'entity' AND l.to_id = ANY($2::uuid[]))
    )
`;

const INSERT_COMMUNITY_SQL = `
  INSERT INTO communities (tenant_id, level, community_id, title, content, entity_ids, metadata)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  RETURNING id
`;

// `embeddings.source_id` is polymorphic with no FK to `communities` (see
// migrations/0003's own comment), so a re-run's clearing step must delete
// both tables explicitly rather than relying on cascade — both statements
// run on the SAME tenant-scoped client (withTenantScopedConnection already
// wraps every call in BEGIN...COMMIT), so the pair is atomic. Mirrors
// pg-raptor-store.ts's identical DELETE_SUMMARY_EMBEDDINGS_SQL/
// DELETE_SUMMARIES_SQL pair for Layer 3.
const DELETE_COMMUNITY_EMBEDDINGS_SQL = `
  DELETE FROM embeddings WHERE tenant_id = $1 AND source_type = 'community'
`;
const DELETE_COMMUNITIES_SQL = `
  DELETE FROM communities WHERE tenant_id = $1
`;

interface EntityRow {
  id: string;
  type: string;
  name: string;
}

interface LinkSensitivityRow {
  sensitivity: Sensitivity;
}

export class PgCommunityStore implements CommunityStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async resolveEntityTenant(entityId: string): Promise<string | null> {
    const client = await this.pools.default.connect();
    try {
      const { rows } = await client.query<{ tenant_id: string | null }>(RESOLVE_ENTITY_TENANT_SQL, [entityId]);
      return rows[0]?.tenant_id ?? null;
    } finally {
      client.release();
    }
  }

  async loadEntities(tenantID: string, entityIds: readonly string[]): Promise<EntityDescriptor[]> {
    if (entityIds.length === 0) {
      return [];
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<EntityRow>(SELECT_ENTITIES_SQL, [tenantID, entityIds]);
      return rows.map((row): EntityDescriptor => ({ id: row.id, type: row.type, name: row.name }));
    });
  }

  async loadPolicyExcludedEntityIds(tenantID: string, entityIds: readonly string[]): Promise<string[]> {
    if (entityIds.length === 0) {
      return [];
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ id: string }>(SELECT_POLICY_EXCLUDED_ENTITY_IDS_SQL, [tenantID, entityIds]);
      return rows.map((row) => row.id);
    });
  }

  async loadLinkSensitivities(tenantID: string, entityIds: readonly string[]): Promise<Sensitivity[]> {
    if (entityIds.length === 0) {
      return [];
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<LinkSensitivityRow>(SELECT_LINK_SENSITIVITIES_SQL, [tenantID, entityIds]);
      return rows.map((row) => row.sensitivity);
    });
  }

  async saveCommunity(tenantID: string, community: CommunityWrite): Promise<string> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ id: string }>(INSERT_COMMUNITY_SQL, [
        tenantID,
        community.level,
        community.communityId,
        community.title,
        community.content,
        community.entityIds,
        JSON.stringify({ sensitivity: community.sensitivity }),
      ]);
      const communityId = rows[0]!.id;

      await insertEmbeddingRow(client, tenantID, "community", communityId, community.embedding, community.embeddingModel);

      return communityId;
    });
  }

  async clearCommunities(tenantID: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await client.query(DELETE_COMMUNITY_EMBEDDINGS_SQL, [tenantID]);
      await client.query(DELETE_COMMUNITIES_SQL, [tenantID]);
    });
  }
}
