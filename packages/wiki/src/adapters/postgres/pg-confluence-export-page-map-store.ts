// Postgres-backed `ConfluenceExportPageMapStore` implementation (architecture
// rule 3 — domain defines `ConfluenceExportPageMapStore`, this adapter
// package provides `PgConfluenceExportPageMapStore`). Sole owner of
// `wiki.confluence_export_page_map` reads/writes (architecture rule 11).
// Mirrors `PgConfluenceExportConfigStore`'s shape exactly — same
// (pool map, TenantResolver) resolve-then-acquire pattern via
// `withTenantScopedConnection`, since this table lives in the SAME `wiki`
// schema, `db_target`-routed identically.
//
// `run-confluence-export.ts`'s tree walk calls `.get`/`.upsert` once PER
// PAGE — a tenant with a few hundred pages would otherwise re-run
// `tenantResolver.resolve` (a real `tenancy.tenant` SELECT) hundreds of
// times over for the SAME tenant within one export run, pure redundant load
// against the scheduler's own goal of avoiding pool exhaustion (a
// `code-review` finding). `cachedResolver` memoizes each tenant's
// resolution for `TENANT_RESOLUTION_CACHE_TTL_MS`, scoped to THIS adapter
// instance — bounded, not indefinite, since this store is a process-lifetime
// singleton (main.ts) and an unbounded cache would keep routing a
// since-suspended/retargeted tenant by its stale resolution forever. Each
// `.get`/`.upsert` call still acquires/releases its own short-lived pooled
// connection exactly as before — only the `tenancy.tenant` lookup is cached,
// never a connection held open across this file's own (slow, external)
// Confluence write-client calls.
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { ConfluenceExportPageMapRecord, ConfluenceExportPageMapStore, UpsertConfluenceExportPageMapInput } from "../../domain/confluence-export-ports.js";
import { DEFAULT_CLOCK, type Clock } from "../../domain/confluence-export-config.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

/** How long a `TenantResolver.resolve` result is reused for the same
 *  tenantId before this adapter re-resolves it — long enough to cover one
 *  export run's page-map traffic for a large tree, short enough that a
 *  tenant suspended/offboarded/retargeted mid-run is picked up on the very
 *  next run rather than staying stale indefinitely. */
export const TENANT_RESOLUTION_CACHE_TTL_MS = 60_000;

interface CachedResolution {
  readonly resolution: TenantResolution;
  readonly expiresAt: number;
}

/** Wraps a `TenantResolver`, memoizing successful AND unsuccessful
 *  resolutions alike per tenantId for `TENANT_RESOLUTION_CACHE_TTL_MS` — a
 *  suspended/offboarding tenant should stay "no" for the cache window too,
 *  not bypass the cache and hit Postgres every call. */
class CachingTenantResolver implements TenantResolver {
  private readonly cache = new Map<string, CachedResolution>();

  constructor(
    private readonly inner: TenantResolver,
    private readonly clock: Clock,
  ) {}

  async resolve(tenantID: string): Promise<TenantResolution> {
    const now = this.clock.now().getTime();
    const cached = this.cache.get(tenantID);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.resolution;
    }

    const resolution = await this.inner.resolve(tenantID);
    this.cache.set(tenantID, { resolution, expiresAt: now + TENANT_RESOLUTION_CACHE_TTL_MS });
    return resolution;
  }
}

interface ConfluenceExportPageMapRow {
  tenant_id: string;
  wiki_page_id: string;
  confluence_page_id: string;
  confluence_version: number;
  last_synced_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to
 *  ISO 8601 either way (same convention every other Postgres adapter in this
 *  repo already follows — mirrors `PgConfluenceExportConfigStore`'s own
 *  `toIso`). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toConfluenceExportPageMapRecord(row: ConfluenceExportPageMapRow): ConfluenceExportPageMapRecord {
  return {
    tenantId: row.tenant_id,
    wikiPageId: row.wiki_page_id,
    confluencePageId: row.confluence_page_id,
    confluenceVersion: row.confluence_version,
    lastSyncedAt: toIso(row.last_synced_at),
  };
}

const CONFLUENCE_EXPORT_PAGE_MAP_COLUMNS = `tenant_id, wiki_page_id, confluence_page_id, confluence_version, last_synced_at`;

const GET_SQL = `
  SELECT ${CONFLUENCE_EXPORT_PAGE_MAP_COLUMNS} FROM wiki.confluence_export_page_map
  WHERE tenant_id = $1 AND wiki_page_id = $2
`;

// Upsert keyed on the table's own primary key (tenant_id, wiki_page_id) —
// migrations/0007's own header comment: "at most one Confluence destination
// page tracked per wiki page per tenant."
const UPSERT_SQL = `
  INSERT INTO wiki.confluence_export_page_map (tenant_id, wiki_page_id, confluence_page_id, confluence_version)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (tenant_id, wiki_page_id) DO UPDATE SET
    confluence_page_id = EXCLUDED.confluence_page_id,
    confluence_version = EXCLUDED.confluence_version,
    last_synced_at = now()
  RETURNING ${CONFLUENCE_EXPORT_PAGE_MAP_COLUMNS}
`;

const DELETE_ALL_FOR_TENANT_SQL = `DELETE FROM wiki.confluence_export_page_map WHERE tenant_id = $1`;

export class PgConfluenceExportPageMapStore implements ConfluenceExportPageMapStore {
  private readonly cachedResolver: TenantResolver;

  constructor(
    private readonly pools: TenantPoolMap,
    tenantResolver: TenantResolver,
    clock: Clock = DEFAULT_CLOCK,
  ) {
    this.cachedResolver = new CachingTenantResolver(tenantResolver, clock);
  }

  async get(tenantId: string, wikiPageId: string): Promise<ConfluenceExportPageMapRecord | null> {
    return withTenantScopedConnection(this.pools, this.cachedResolver, tenantId, async (client) => {
      const { rows } = await client.query<ConfluenceExportPageMapRow>(GET_SQL, [tenantId, wikiPageId]);
      const found = rows[0];
      return found ? toConfluenceExportPageMapRecord(found) : null;
    });
  }

  async upsert(input: UpsertConfluenceExportPageMapInput): Promise<ConfluenceExportPageMapRecord> {
    return withTenantScopedConnection(this.pools, this.cachedResolver, input.tenantId, async (client) => {
      const { rows } = await client.query<ConfluenceExportPageMapRow>(UPSERT_SQL, [
        input.tenantId,
        input.wikiPageId,
        input.confluencePageId,
        input.confluenceVersion,
      ]);
      const upserted = rows[0];
      if (!upserted) {
        throw new Error("wiki.confluence_export_page_map upsert returned no row");
      }
      return toConfluenceExportPageMapRecord(upserted);
    });
  }

  async deleteAllForTenant(tenantId: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.cachedResolver, tenantId, async (client) => {
      await client.query(DELETE_ALL_FOR_TENANT_SQL, [tenantId]);
    });
  }
}
