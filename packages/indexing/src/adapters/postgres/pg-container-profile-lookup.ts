// Postgres `ContainerProfileLookup` (docs/plans/plan-codebase-conventions.md Phase 5, R23). One indexed query per result
// page: hit refs (by primary key) -> their code document -> the profile document of the same (repo, branch). The profile
// must pass the SAME document sensitivity gate `knowhow_fetch` applies (`documentSensitivityGateSql`, fail closed), so a
// pointer is never reported to a caller who could not fetch it; RLS bounds every read to the caller's tenant. It
// short-circuits before touching the database when profiles are off, the tenant is not allowlisted, or no hit is a code
// chunk/proposition. The profile `source` string comes from the composition root (indexing hard-codes no consumer).

import type { TenantResolver } from "@knowhow/tenancy";

import type { ContainerProfileLookupRequest, ContainerProfilePointer } from "../../domain/dtos.js";
import { sensitivityRank } from "../../domain/index-query-filters.js";
import type { ContainerProfileLookup } from "../../domain/ports.js";
import { documentSensitivityGateSql } from "./pg-index-query.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export const MAX_PROFILE_LOOKUP_REFS = 200;
const LOOKUP_STATEMENT_TIMEOUT_MS = 1_500; // a race (withTimeout) cancels nothing; this does
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// $1 tenant, $2 profile source, $3 access rank, $4 chunk ids, $5 proposition ids. The profile is aliased `d` for the shared gate.
const SELECT_PROFILE_POINTERS_SQL = `
  WITH hit AS (
    SELECT 'chunk'::text AS ref_type, c.id AS ref_id, c.document_id FROM chunks c
      WHERE c.tenant_id = $1 AND c.id = ANY($4::uuid[])
    UNION ALL
    SELECT 'proposition', p.id, p.document_id FROM propositions p
      WHERE p.tenant_id = $1 AND p.id = ANY($5::uuid[])
  )
  SELECT hit.ref_type, hit.ref_id::text AS ref_id, d.id::text AS profile_id
  FROM hit
  JOIN documents code ON code.id = hit.document_id AND code.tenant_id = $1 AND code.source = 'code'
  JOIN documents d ON d.tenant_id = $1 AND d.source = $2
    AND d.metadata->>'repo' = code.metadata->>'repo' AND d.metadata->>'branch' = code.metadata->>'branch'
  WHERE true${documentSensitivityGateSql("$3")}
`;

export interface PgContainerProfileLookupOptions {
  /** `documents.source` of profile documents (the consumer's constant, supplied by the composition root). */
  profileSource: string;
  /** False = the lookup never reads anything (CONVENTIONS_ENABLED off). */
  enabled: boolean;
  /** Tenants that may receive a pointer (the conventions allowlist); a de-allowlisted tenant gets none. */
  tenantIds: readonly string[];
}

export class PgContainerProfileLookup implements ContainerProfileLookup {
  private readonly tenants: ReadonlySet<string>;

  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
    private readonly options: PgContainerProfileLookupOptions,
  ) {
    this.tenants = new Set(options.tenantIds);
  }

  async lookup(request: ContainerProfileLookupRequest): Promise<ContainerProfilePointer[]> {
    if (!this.options.enabled || !this.tenants.has(request.tenantId)) return [];
    const refs = request.refs.slice(0, MAX_PROFILE_LOOKUP_REFS).filter((ref) => UUID.test(ref.id));
    const chunkIds = refs.filter((ref) => ref.type === "chunk").map((ref) => ref.id);
    const propositionIds = refs.filter((ref) => ref.type === "proposition").map((ref) => ref.id);
    if (chunkIds.length + propositionIds.length === 0) return [];

    const rows = await withTenantScopedConnection(
      this.pools,
      this.tenantResolver,
      request.tenantId,
      async (client) =>
        (
          await client.query<{ ref_type: "chunk" | "proposition"; ref_id: string; profile_id: string }>(SELECT_PROFILE_POINTERS_SQL, [
            request.tenantId,
            this.options.profileSource,
            sensitivityRank(request.accessLevel),
            chunkIds,
            propositionIds,
          ])
        ).rows,
      { statementTimeoutMs: LOOKUP_STATEMENT_TIMEOUT_MS },
    );
    return rows.map((row) => ({ ref: { type: row.ref_type, id: row.ref_id }, profileDocumentId: row.profile_id }));
  }
}
