// Postgres `SourceCoverageReader` (spec-mcp-server.md "knowhow_sources"): one grouped read over `documents`.
// Visibility is the search predicate, not a copy of it: `viewerFilterSql` (the one viewer predicate) and
// `SENSITIVITY_FILTER_SQL` (the one fact-sensitivity predicate, $2 = the caller's rank) are imported, so a change to
// either reaches this read. A document counts only if it passes the viewer filter and has a chunk within the caller's sensitivity level. Search also drops expired and superseded facts, which this read does not, so a count can exceed what a default search returns.
import type { TenantResolver } from "@knowhow/tenancy";

import { sensitivityRank } from "../../domain/index-query-filters.js";
import type { SourceCoverageReader, SourceCoverageRequest, SourceCoverageRow } from "../../domain/ports.js";
import { SENSITIVITY_FILTER_SQL } from "./pg-index-query.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";
import { viewerFilterSql, viewerGroupsParam } from "./viewer-filter.js";

export const MAX_SOURCE_COVERAGE_ROWS = 500;
const STATEMENT_TIMEOUT_MS = 10_000;

// $1 tenant, $2 caller rank, $3 viewer, $4 viewer groups, $5 limit (overfetched by one to detect truncation).
export const SOURCE_COVERAGE_SQL = `
  SELECT d.source, d.container_key, count(*)::text AS n, max(d.updated_at)::text AS last_indexed_at,
         bool_and(d.llm_enrichment) AS all_llm, bool_or(d.llm_enrichment) AS any_llm
  FROM documents d
  WHERE d.tenant_id = $1
    AND ${viewerFilterSql("d", "$3", "$4")}
    AND EXISTS (
      SELECT 1 FROM chunks c
      JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
      WHERE c.document_id = d.id AND c.tenant_id = d.tenant_id AND ${SENSITIVITY_FILTER_SQL}
    )
  GROUP BY d.source, d.container_key
  ORDER BY d.source ASC, d.container_key ASC NULLS FIRST
  LIMIT $5
`;

interface Row {
  source: string;
  container_key: string | null;
  n: string;
  last_indexed_at: string;
  all_llm: boolean;
  any_llm: boolean;
}

export class PgSourceCoverageReader implements SourceCoverageReader {
  constructor(
    private readonly pools: TenantPoolMap,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly tenantResolver: TenantResolver,
  ) {}

  async list(req: SourceCoverageRequest): Promise<{ rows: SourceCoverageRow[]; truncated: boolean }> {
    const limit = Math.min(Math.max(1, req.limit), MAX_SOURCE_COVERAGE_ROWS);
    const found = await withTenantScopedConnection(
      this.pools,
      this.tenantResolver,
      req.tenantId,
      async (client) => {
        const { rows } = await client.query<Row>(SOURCE_COVERAGE_SQL, [
          req.tenantId,
          sensitivityRank(req.accessLevel),
          req.viewer,
          viewerGroupsParam(req.viewer, req.viewerGroups),
          limit + 1,
        ]);
        return rows;
      },
      { statementTimeoutMs: STATEMENT_TIMEOUT_MS },
    );
    return {
      truncated: found.length > limit,
      rows: found.slice(0, limit).map((r) => ({
        source: r.source,
        containerKey: r.container_key,
        documentCount: Number(r.n),
        lastIndexedAt: new Date(r.last_indexed_at).toISOString(),
        llmEnrichment: r.all_llm ? "on" : r.any_llm ? "mixed" : "off",
      })),
    };
  }
}
