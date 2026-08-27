// Postgres-backed `RaptorStore` implementation (architecture rule 3 —
// domain defines `RaptorStore`, this adapter package provides
// `PgRaptorStore`). Reuses the SAME (pool map, TenantResolver)
// resolve-then-acquire pattern as every other Postgres adapter in this
// package (tenant-scoped.ts), and the SAME `insertEmbeddingRow` helper
// `PgDocumentStore`/`PgVectorStore` already share (embedding-row.ts) so a
// summary's own embeddings row lands via the exact same INSERT the rest of
// the schema uses.

import type { TenantResolver } from "@knowhow/tenancy";

import type { RaptorMember, Sensitivity, SummaryWrite } from "../../domain/dtos.js";
import type { RaptorStore } from "../../domain/ports.js";
import { insertEmbeddingRow, parseVectorLiteral } from "./embedding-row.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const SELECT_CHUNK_VECTORS_SQL = `
  SELECT c.id, c.content, e.embedding, fc.sensitivity
  FROM chunks c
  JOIN embeddings e ON e.source_id = c.id AND e.source_type = 'chunk' AND e.tenant_id = c.tenant_id
  JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
  WHERE c.tenant_id = $1
`;

const SELECT_SUMMARY_VECTORS_SQL = `
  SELECT s.id, s.content, e.embedding, s.metadata, s.chunk_ids
  FROM summaries s
  JOIN embeddings e ON e.source_id = s.id AND e.source_type = 'summary' AND e.tenant_id = s.tenant_id
  WHERE s.tenant_id = $1 AND s.level = $2
`;

const INSERT_SUMMARY_SQL = `
  INSERT INTO summaries (tenant_id, level, content, source, chunk_ids, metadata)
  VALUES ($1, $2, $3, $4, $5, $6)
  RETURNING id
`;

// `embeddings.source_id` is polymorphic with no FK to `summaries` (see
// migrations/0003's own comment), so a re-run's clearing step must delete
// both tables explicitly rather than relying on cascade — both statements
// run on the SAME tenant-scoped client (withTenantScopedConnection already
// wraps every call in BEGIN...COMMIT), so the pair is atomic.
const DELETE_SUMMARY_EMBEDDINGS_SQL = `
  DELETE FROM embeddings WHERE tenant_id = $1 AND source_type = 'summary'
`;
const DELETE_SUMMARIES_SQL = `
  DELETE FROM summaries WHERE tenant_id = $1
`;

interface ChunkVectorRow {
  id: string;
  content: string;
  embedding: string;
  sensitivity: Sensitivity;
}

interface SummaryVectorRow {
  id: string;
  content: string;
  embedding: string;
  metadata: { sensitivity?: Sensitivity } | null;
  chunk_ids: string[];
}

/** `summaries.metadata.sensitivity` is where BuildRaptorTree's own
 * max-member-sensitivity computation (domain/raptor-sensitivity.ts) is
 * recorded (spec-indexing.md "Retrieval interplay"). A summary row with no
 * recorded sensitivity should never occur in practice (every write goes
 * through `saveSummary` below, which always sets it) — this fallback exists
 * defensively, and deliberately falls back to the MOST restrictive value
 * rather than the least, so a missing signal can never become a sensitivity
 * bypass. */
const FALLBACK_SENSITIVITY: Sensitivity = "confidential";

export class PgRaptorStore implements RaptorStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async loadChunkVectors(tenantID: string): Promise<RaptorMember[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<ChunkVectorRow>(SELECT_CHUNK_VECTORS_SQL, [tenantID]);
      return rows.map(
        (row): RaptorMember => ({
          id: row.id,
          content: row.content,
          embedding: parseVectorLiteral(row.embedding),
          sensitivity: row.sensitivity,
          chunkIds: [row.id],
        }),
      );
    });
  }

  async loadSummaryVectors(tenantID: string, level: number): Promise<RaptorMember[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<SummaryVectorRow>(SELECT_SUMMARY_VECTORS_SQL, [tenantID, level]);
      return rows.map(
        (row): RaptorMember => ({
          id: row.id,
          content: row.content,
          embedding: parseVectorLiteral(row.embedding),
          sensitivity: row.metadata?.sensitivity ?? FALLBACK_SENSITIVITY,
          chunkIds: row.chunk_ids,
        }),
      );
    });
  }

  async saveSummary(tenantID: string, summary: SummaryWrite): Promise<string> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ id: string }>(INSERT_SUMMARY_SQL, [
        tenantID,
        summary.level,
        summary.content,
        summary.source,
        summary.chunkIds,
        JSON.stringify({ sensitivity: summary.sensitivity }),
      ]);
      const summaryId = rows[0]!.id;

      await insertEmbeddingRow(client, tenantID, "summary", summaryId, summary.embedding, summary.embeddingModel);

      return summaryId;
    });
  }

  async clearSummaries(tenantID: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await client.query(DELETE_SUMMARY_EMBEDDINGS_SQL, [tenantID]);
      await client.query(DELETE_SUMMARIES_SQL, [tenantID]);
    });
  }
}
