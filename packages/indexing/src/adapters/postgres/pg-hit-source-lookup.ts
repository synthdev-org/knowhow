/* eslint-disable @typescript-eslint/array-type, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `HitSourceLookup` (spec-agent-notes.md R20d): hit refs (by primary key) -> `documents.source`, one
// indexed query per result page. RLS bounds the read to the caller's tenant; non-UUID ids never reach SQL.

import type { TenantResolver } from "@knowhow/tenancy";

import type { HitSourceLookup, HitSourceLookupRef } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";
import { viewerFilterSql, viewerGroupsParam } from "./viewer-filter.js";

export const MAX_HIT_SOURCE_LOOKUP_REFS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// $1 tenant, $2 chunk ids, $3 proposition ids, $4 viewer, $5 the viewer's group ids (a ref the viewer cannot read is simply absent).
export const SELECT_HIT_SOURCES_SQL = `
  SELECT 'chunk'::text AS ref_type, c.id::text AS ref_id, d.source, d.visibility, d.group_id::text AS group_id FROM chunks c
    JOIN documents d ON d.id = c.document_id AND d.tenant_id = $1
    WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[]) AND ${viewerFilterSql("d", "$4", "$5")}
  UNION ALL
  SELECT 'proposition', p.id::text, d.source, d.visibility, d.group_id::text FROM propositions p
    JOIN documents d ON d.id = p.document_id AND d.tenant_id = $1
    WHERE p.tenant_id = $1 AND p.id = ANY($3::uuid[]) AND ${viewerFilterSql("d", "$4", "$5")}
`;

export class PgHitSourceLookup implements HitSourceLookup {
  constructor(
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async lookup(request: { tenantId: string; viewer: string | null; viewerGroups: readonly string[]; refs: readonly HitSourceLookupRef[] }): Promise<Array<{ ref: HitSourceLookupRef; source: string }>> {
    const refs = request.refs.filter((ref) => UUID.test(ref.id)).slice(0, MAX_HIT_SOURCE_LOOKUP_REFS);
    const chunkIds = refs.filter((ref) => ref.type === "chunk").map((ref) => ref.id);
    const propositionIds = refs.filter((ref) => ref.type === "proposition").map((ref) => ref.id);
    if (chunkIds.length + propositionIds.length === 0) return [];
    const rows = await withTenantScopedConnection(this.pools, this.tenantResolver, request.tenantId, async (client) => {
      const result = await client.query<{ ref_type: "chunk" | "proposition"; ref_id: string; source: string; visibility: "private" | "org" | "group"; group_id: string | null }>(SELECT_HIT_SOURCES_SQL, [
        request.tenantId,
        chunkIds,
        propositionIds,
        request.viewer,
        viewerGroupsParam(request.viewer, request.viewerGroups),
      ]);
      return result.rows;
    });
    return rows.map((row) => ({ ref: { type: row.ref_type, id: row.ref_id }, source: row.source, visibility: row.visibility, ...(row.group_id !== null && { groupId: row.group_id }) }));
  }
}
