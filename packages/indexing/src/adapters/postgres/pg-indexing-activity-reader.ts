// Postgres `IndexingActivityReader` (spec-activity.md): one tenant-scoped (RLS) count over chunks.created_at.

import type { TenantResolver } from "@knowhow/tenancy";

import type { IndexingActivityCounts, IndexingActivityReader } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const HOUR_MS = 60 * 60 * 1000;

const COUNT_RECENT_CHUNKS_SQL = `
  SELECT count(*) FILTER (WHERE created_at >= $3)::text AS last_hour,
         count(*)::text AS last_24h
  FROM chunks
  WHERE tenant_id = $1 AND created_at >= $2
`;

export class PgIndexingActivityReader implements IndexingActivityReader {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async countRecentChunks(tenantId: string, now: Date): Promise<IndexingActivityCounts> {
    const since24h = new Date(now.getTime() - 24 * HOUR_MS);
    const sinceHour = new Date(now.getTime() - HOUR_MS);
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ last_hour: string; last_24h: string }>(COUNT_RECENT_CHUNKS_SQL, [
        tenantId,
        since24h,
        sinceHour,
      ]);
      return { chunksLastHour: Number(rows[0]!.last_hour), chunksLast24h: Number(rows[0]!.last_24h) };
    });
  }
}
