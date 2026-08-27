// Postgres-backed `VectorStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `VectorStore`, this adapter package provides `PgVectorStore`).
//
// Accepts the tenant pool map + `TenantResolver` as constructor dependencies
// (architecture rule 5 — wire dependencies at the edge; mirrors
// llm-usage/'s `PgUsageRecorder` convention) — this class never constructs
// its own DB connections.
//
// `upsert` is the only method Phase 2 exercises (plan-phase-2.md: "the write
// path exercised here"); `search` is declared per the port's "declare now,
// implement at the layer that needs it" convention but throws
// `NotImplementedUntilPhase4` — it is a Phase-4 read-path concern
// (spec-search.md), not called by anything this phase.

import type { TenantResolver } from "@knowhow/tenancy";

import { NotImplementedUntilPhase4 } from "../../domain/errors.js";
import type { VectorStore } from "../../domain/ports.js";
import { insertEmbeddingRow, type EmbeddingSourceType } from "./embedding-row.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export class PgVectorStore implements VectorStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async upsert(
    tenantID: string,
    sourceType: EmbeddingSourceType,
    sourceId: string,
    embedding: number[],
    model: string,
  ): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, (client) =>
      insertEmbeddingRow(client, tenantID, sourceType, sourceId, embedding, model),
    );
  }

  async search(
    _tenantID: string,
    _embedding: number[],
    _opts: { sourceTypes: EmbeddingSourceType[]; limit: number },
  ): Promise<unknown> {
    throw new NotImplementedUntilPhase4("VectorStore.search");
  }
}
