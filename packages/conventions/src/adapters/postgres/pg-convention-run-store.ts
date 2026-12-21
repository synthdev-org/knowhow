// Sole reader/writer of `convention_run` (architecture rule 11). Every method runs through
// `withTenantScopedConnection`, so RLS is the second wall behind the explicit `tenant_id` predicates.
import type { TenantResolver } from "@knowhow/tenancy";

import type { ConventionRunPatch, ConventionRunRecord, ConventionRunStore } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export interface PgConventionRunStoreDeps {
  readonly pools: TenantPoolMap;
  readonly tenantResolver: TenantResolver;
}

interface Row {
  tenant_id: string;
  profile_id: string;
  repo: string;
  branch: string;
  status: ConventionRunRecord["status"];
  content_fingerprint: string | null;
  sensitivity: ConventionRunRecord["sensitivity"];
  sensitivity_fingerprint: string | null;
  title: string | null;
  content: string | null;
  base_content: string | null;
  rules_dirty: boolean;
  published_at: Date | string | null;
  missing_cycles: number;
  empty_listing_cycles: number;
  epoch: string | number;
  source_hashes: Record<string, string> | null;
  generated_at: Date | string | null;
  lease_expires_at: Date | string | null;
  heartbeat_at: Date | string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  tokens_estimated: string | number;
  outcome: string | null;
  last_checked_at: Date | string | null;
  updated_at: Date | string;
}

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const isoOrNull = (v: Date | string | null): string | null => (v === null ? null : iso(v));

function toRecord(r: Row): ConventionRunRecord {
  return {
    tenantId: r.tenant_id,
    profileId: r.profile_id,
    repo: r.repo,
    branch: r.branch,
    status: r.status,
    contentFingerprint: r.content_fingerprint,
    sensitivity: r.sensitivity,
    sensitivityFingerprint: r.sensitivity_fingerprint,
    title: r.title,
    content: r.content,
    baseContent: r.base_content,
    rulesDirty: r.rules_dirty,
    publishedAt: isoOrNull(r.published_at),
    missingCycles: r.missing_cycles,
    emptyListingCycles: r.empty_listing_cycles,
    epoch: Number(r.epoch),
    sourceHashes: r.source_hashes,
    generatedAt: isoOrNull(r.generated_at),
    leaseExpiresAt: isoOrNull(r.lease_expires_at),
    heartbeatAt: isoOrNull(r.heartbeat_at),
    startedAt: isoOrNull(r.started_at),
    finishedAt: isoOrNull(r.finished_at),
    tokensEstimated: Number(r.tokens_estimated),
    outcome: r.outcome,
    lastCheckedAt: isoOrNull(r.last_checked_at),
    updatedAt: iso(r.updated_at),
  };
}

/** Patch field -> column. A fixed whitelist: column names never come from input. */
const COLUMNS: Readonly<Record<string, string>> = {
  status: "status",
  contentFingerprint: "content_fingerprint",
  sensitivity: "sensitivity",
  sensitivityFingerprint: "sensitivity_fingerprint",
  title: "title",
  content: "content",
  baseContent: "base_content",
  rulesDirty: "rules_dirty",
  publishedAt: "published_at",
  missingCycles: "missing_cycles",
  emptyListingCycles: "empty_listing_cycles",
  sourceHashes: "source_hashes",
  generatedAt: "generated_at",
  leaseExpiresAt: "lease_expires_at",
  heartbeatAt: "heartbeat_at",
  startedAt: "started_at",
  finishedAt: "finished_at",
  tokensEstimated: "tokens_estimated",
  outcome: "outcome",
  lastCheckedAt: "last_checked_at",
};

export class PgConventionRunStore implements ConventionRunStore {
  constructor(private readonly deps: PgConventionRunStoreDeps) {}

  private scoped<T>(tenantId: string, fn: Parameters<typeof withTenantScopedConnection<T>>[3]): Promise<T> {
    return withTenantScopedConnection(this.deps.pools, this.deps.tenantResolver, tenantId, fn);
  }

  async get(tenantId: string, profileId: string): Promise<ConventionRunRecord | null> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>("SELECT * FROM convention_run WHERE tenant_id = $1 AND profile_id = $2", [tenantId, profileId]);
      return rows[0] ? toRecord(rows[0]) : null;
    });
  }

  async list(tenantId: string): Promise<ConventionRunRecord[]> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<Row>("SELECT * FROM convention_run WHERE tenant_id = $1 ORDER BY profile_id", [tenantId]);
      return rows.map(toRecord);
    });
  }

  async upsert(tenantId: string, patch: ConventionRunPatch): Promise<void> {
    await this.write(tenantId, patch, null);
  }

  async claimLease(tenantId: string, patch: ConventionRunPatch, nowIso: string): Promise<boolean> {
    return (await this.write(tenantId, patch, nowIso)) > 0;
  }

  /** The one INSERT .. ON CONFLICT writer. With `claimAt`, the update branch only applies when the stored lease is free or expired (the compare-and-set); returns the rows written. */
  private async write(tenantId: string, patch: ConventionRunPatch, claimAt: string | null): Promise<number> {
    const entries = Object.entries(patch).filter(([key, value]) => key in COLUMNS && value !== undefined);
    const columns = entries.map(([key]) => COLUMNS[key]!);
    // jsonb: serialise explicitly (an object is JSON; null clears). Everything else passes through.
    const values = entries.map(([key, value]) => (key === "sourceHashes" && value !== null ? JSON.stringify(value) : value));
    // $1..$4 are the key and the seed; the patch columns follow. A new row takes the patch (or the column default).
    const insertCols = ["tenant_id", "profile_id", "repo", "branch", ...columns];
    const placeholders = insertCols.map((_, i) => `$${i + 1}`);
    const sets = [...columns.map((c) => `${c} = EXCLUDED.${c}`), "updated_at = now()"];
    const params: unknown[] = [tenantId, patch.profileId, patch.repo, patch.branch, ...values];
    let guard = "";
    if (claimAt !== null) {
      params.push(claimAt);
      guard = ` WHERE convention_run.lease_expires_at IS NULL OR convention_run.lease_expires_at <= $${params.length}::timestamptz`;
    }
    return this.scoped(tenantId, async (client) => {
      const result = await client.query(
        `INSERT INTO convention_run (${insertCols.join(", ")}) VALUES (${placeholders.join(", ")})
         ON CONFLICT (tenant_id, profile_id) DO UPDATE SET ${sets.join(", ")}${guard}
         RETURNING tenant_id`,
        params,
      );
      return result.rows.length;
    });
  }

  async bumpEpoch(tenantId: string, profileId: string, repo: string, branch: string): Promise<number> {
    return this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ epoch: string | number }>(
        `INSERT INTO convention_run (tenant_id, profile_id, repo, branch, status, epoch) VALUES ($1, $2, $3, $4, 'purged', 1)
         ON CONFLICT (tenant_id, profile_id) DO UPDATE SET epoch = convention_run.epoch + 1, updated_at = now()
         RETURNING epoch`,
        [tenantId, profileId, repo, branch],
      );
      return Number(rows[0]!.epoch);
    });
  }
}
