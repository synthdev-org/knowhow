// Postgres-backed `CodeResolutionCursorStore` implementation (architecture
// rule 3 — domain defines `CodeResolutionCursorStore`, this adapter package
// provides `PgCodeResolutionCursorStore`). Owns `code_resolution_cursor`
// (migrations/0017_create_code_resolution_cursor.sql — docs/plans/
// plan-code-ast-analysis.md Phase 4). Same (pool map, TenantResolver)
// constructor convention, and the same resolve-then-acquire
// `withTenantScopedConnection` helper, as every other Postgres adapter in
// this package (`PgRaptorStore`/`PgCommunityStore`).

import type { TenantResolver } from "@knowhow/tenancy";

import type { CodeResolutionCursorStore } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const SELECT_RESOLVED_AS_OF_SQL = `
  SELECT resolved_as_of
  FROM code_resolution_cursor
  WHERE tenant_id = $1 AND repo = $2 AND branch = $3
`;

// Upserts on the table's own primary key (tenant_id, repo, branch) —
// migrations/0017. `updated_at` is bumped explicitly rather than relying on
// a trigger (this schema has none for this table).
//
// The `WHERE` guard on the `DO UPDATE` makes this write monotonic: without
// it, resolution-scheduler.ts's own per-container timeout race (`runOneContainer`'s
// doc comment — a container that loses the race keeps running in the
// background; it isn't, and can't be, cancelled) lets an abandoned run's late
// completion overwrite a NEWER run's already-advanced cursor with its own
// older `resolvedAsOf`, regressing the watermark and re-triggering
// unnecessary re-resolution of files the newer run already covered. A
// same-or-later write still applies (`>=`, not `>`) so a run that legitimately
// re-observes its own already-applied `resolvedAsOf` (e.g. a retry) still
// bumps `updated_at`.
const UPSERT_RESOLVED_AS_OF_SQL = `
  INSERT INTO code_resolution_cursor (tenant_id, repo, branch, resolved_as_of)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (tenant_id, repo, branch)
  DO UPDATE SET resolved_as_of = EXCLUDED.resolved_as_of, updated_at = now()
  WHERE EXCLUDED.resolved_as_of >= code_resolution_cursor.resolved_as_of
`;

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export class PgCodeResolutionCursorStore implements CodeResolutionCursorStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async getResolvedAsOf(tenantID: string, repo: string, branch: string): Promise<string | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ resolved_as_of: string | Date }>(SELECT_RESOLVED_AS_OF_SQL, [
        tenantID,
        repo,
        branch,
      ]);
      if (rows.length === 0) {
        return null; // "never run for this container" — a full pass.
      }
      return toIso(rows[0]!.resolved_as_of);
    });
  }

  async upsertResolvedAsOf(tenantID: string, repo: string, branch: string, resolvedAsOf: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await client.query(UPSERT_RESOLVED_AS_OF_SQL, [tenantID, repo, branch, resolvedAsOf]);
    });
  }
}
