// Postgres-backed `UsageQuery` implementation — the read-side counterpart to
// `PgUsageRecorder`, backing `GetUsageSummary`/`GetTotalCost` (no consumer
// yet; built per docs/plans/plan-phase-1.md "2. llm-usage/"). Same
// constructor-injected pool map + `TenantResolver` convention as
// `PgUsageRecorder` (architecture rule 5).

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type { CallSite } from "../../domain/call-site.js";
import { MalformedCursorError } from "../../domain/usage-query.js";
import type {
  ListUsageEntriesOpts,
  TotalCostResult,
  UsageEntryPage,
  UsageLogEntry,
  UsageQuery,
  UsageRangeOpts,
  UsageSummaryOpts,
  UsageSummaryRow,
} from "../../domain/usage-query.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

// `created_at` is `timestamptz`; `date_trunc` buckets it in whatever
// timezone the current session happens to be in, which is not guaranteed to
// be UTC (no `SET TIME ZONE`/`timezone` pool option is set anywhere in this
// repo — apps/server/src/main.ts's `Pool` config only sets timeouts). Every
// UTC-boundary caller of this grouping (needs-attention.ts's
// `dayKeyToUtcMs`/`enumerateDays`, LlmUsageScreen.tsx's `toRangeIso`/
// `toExclusiveToIso`) assumes day buckets are UTC-aligned, so a non-UTC
// session would silently misattribute calls near midnight to the wrong day
// (code-review finding). Force UTC explicitly rather than relying on the
// deployment's Postgres default.
const GROUP_BY_COLUMN: Record<UsageSummaryOpts["groupBy"], string> = {
  provider: "provider",
  model: "model",
  call_site: "call_site",
  day: "date_trunc('day', created_at AT TIME ZONE 'UTC')::text",
};

interface SummaryRow {
  group_key: string;
  input_tokens: string;
  output_tokens: string;
  // NULL only if at least one call in the group has no priced row —
  // aggregated with a raw SQL CASE below (see summarize()).
  cost_usd: string | null;
  call_count: string;
  error_count: string;
}

interface TotalCostRow {
  total_cost_usd: string | null;
  total_input_tokens: string;
  total_output_tokens: string;
  call_count: string;
}

// `listEntries`' row-level SELECT/cursor shape mirrors
// `packages/indexing/src/adapters/postgres/pg-conflict-admin.ts`'s
// `listConflicts` exactly: overfetch by `limit + 1`, keyset-paginate on
// `(created_at, id) DESC` (a composite, not `id`-only, because `created_at`
// is not unique — two rows can share a timestamp), trim back to `limit`,
// mint `nextCursor` from the last kept row. The base64-JSON opaque-cursor
// codec itself is `@knowhow/cursor-codec`'s `encodeCompositeCursor`/
// `decodeCompositeCursor` (code-review finding — this and
// `pg-conflict-admin.ts` had drifted into two independent copies of the
// identical pattern); only the UUID `isValidId` check and the
// `MalformedCursorError` wrapping below are specific to this adapter.
interface UsageLogRow {
  id: string;
  provider: string;
  model: string;
  host: string;
  call_site: CallSite;
  input_tokens: string;
  output_tokens: string;
  cached_input_tokens: string | null;
  cost_usd: string | null;
  latency_ms: string;
  status: "success" | "error";
  error_type: "timeout" | "rate_limited" | "malformed_json" | "provider_error" | null;
  // Selected via `to_char(... 'US')`, not the bare column — node-postgres's
  // default type parser converts `timestamptz` to a JS `Date`, which only
  // has millisecond resolution, silently discarding the column's real
  // microsecond precision. Two rows landing in the same millisecond (plausible
  // under concurrent LLM calls) would then mint an identical keyset cursor,
  // permanently excluding whichever row sorts between them from every future
  // page (code-review finding). Always a full-precision string, never a Date.
  created_at: string;
}

interface UsageEntryCursor {
  createdAt: string;
  id: string;
}

function encodeUsageEntryCursor(createdAt: string, id: string): string {
  return encodeCompositeCursor("createdAt", createdAt, id);
}

// Matches Postgres's `uuid` textual representation. Rejecting anything else
// here (rather than letting a malformed value reach `$9::uuid` below) keeps
// a bad cursor a client-input error (`MalformedCursorError` -> 400), not a
// raw driver cast error that `mapUseCaseError` (llm-usage-handlers.ts) can't
// recognize and falls through to a generic 503 for (code-review finding).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeUsageEntryCursor(cursor: string): UsageEntryCursor {
  try {
    const { sortKey, id } = decodeCompositeCursor("createdAt", cursor, (candidateId) =>
      UUID_PATTERN.test(candidateId),
    );
    return { createdAt: sortKey, id };
  } catch (err) {
    if (err instanceof MalformedCompositeCursorError) {
      throw new MalformedCursorError(cursor);
    }
    throw err;
  }
}

// Shared by `summarize` and `totalCost` below (code-review finding — the two
// queries had drifted into two copies of the identical fragment). NULL if
// ANY call in the group is unpriced — never silently zero (spec-llm-
// observability.md "Ports": costUsd is null only if no pricing row covered
// every call in the group).
const NULL_SAFE_COST_SUM_SQL = `
  CASE
    WHEN bool_or(cost_usd IS NULL) THEN NULL
    ELSE SUM(cost_usd)
  END
`;

const LIST_ENTRIES_SQL = `
  SELECT
    id, provider, model, host, call_site, input_tokens, output_tokens,
    cached_input_tokens, cost_usd, latency_ms, status, error_type,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
  FROM llm_usage_log
  WHERE tenant_id = $1
    AND created_at >= $2 AND created_at < $3
    AND ($4::text IS NULL OR provider = $4)
    AND ($5::text IS NULL OR model = $5)
    AND ($6::text IS NULL OR call_site = $6)
    AND ($7::text IS NULL OR status = $7)
    AND ($8::timestamptz IS NULL OR (created_at, id) < ($8::timestamptz, $9::uuid))
  ORDER BY created_at DESC, id DESC
  LIMIT $10
`;

// `cost_usd`/`total_cost_usd` is `NULL` only if at least one call in the
// group is unpriced (never silently `0`) — this null-preserving coercion
// was hand-copied three times below with no shared helper (code-review
// finding). `undefined` collapses to `null` too, needed at the one call
// site (`totalCost` below) where the row itself can be absent (no calls in
// range) as well as the column being null.
function toNullableNumber(value: string | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export class PgUsageQuery implements UsageQuery {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async summarize(tenantID: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]> {
    const groupExpr = GROUP_BY_COLUMN[opts.groupBy];

    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<SummaryRow>(
        `
          SELECT
            ${groupExpr} AS group_key,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            ${NULL_SAFE_COST_SUM_SQL} AS cost_usd,
            COUNT(*) AS call_count,
            COUNT(*) FILTER (WHERE status = 'error') AS error_count
          FROM llm_usage_log
          WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
          GROUP BY ${groupExpr}
        `,
        [tenantID, opts.from, opts.to],
      );

      return rows.map((row) => ({
        groupKey: row.group_key,
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
        costUsd: toNullableNumber(row.cost_usd),
        callCount: Number(row.call_count),
        errorCount: Number(row.error_count),
      }));
    });
  }

  async totalCost(tenantID: string, opts: UsageRangeOpts): Promise<TotalCostResult> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<TotalCostRow>(
        `
          SELECT
            ${NULL_SAFE_COST_SUM_SQL} AS total_cost_usd,
            COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
            COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
            COUNT(*) AS call_count
          FROM llm_usage_log
          WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
        `,
        [tenantID, opts.from, opts.to],
      );

      const row = rows[0];

      return {
        totalCostUsd: toNullableNumber(row?.total_cost_usd),
        totalInputTokens: Number(row?.total_input_tokens ?? 0),
        totalOutputTokens: Number(row?.total_output_tokens ?? 0),
        callCount: Number(row?.call_count ?? 0),
      };
    });
  }

  async listEntries(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage> {
    // Decoded before acquiring a connection (code-review finding) — a
    // malformed cursor is a pure client-input error and should fail without
    // paying for a pool checkout + BEGIN/SET LOCAL + ROLLBACK first.
    const cursor = opts.cursor ? decodeUsageEntryCursor(opts.cursor) : null;

    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<UsageLogRow>(
        LIST_ENTRIES_SQL,
        listEntriesParams(tenantID, opts, cursor),
      );

      const hasMore = rows.length > opts.limit;
      const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;

      const entries = pageRows.map(toUsageLogEntry);

      let nextCursor: string | null = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1]!;
        nextCursor = encodeUsageEntryCursor(last.created_at, last.id);
      }

      return { entries, nextCursor };
    });
  }
}

function listEntriesParams(
  tenantID: string,
  opts: ListUsageEntriesOpts,
  cursor: { createdAt: Date | string; id: string } | null,
): unknown[] {
  const f = opts.filters ?? {};
  return [
    tenantID,
    opts.from,
    opts.to,
    ...[f.provider, f.model, f.callSite, f.status, cursor?.createdAt, cursor?.id].map(orNull),
    opts.limit + 1,
  ];
}

function orNull<T>(v: T | null | undefined): T | null {
  return v ?? null;
}

function toUsageLogEntry(row: UsageLogRow): UsageLogEntry {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    host: row.host,
    callSite: row.call_site,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedInputTokens: toNullableNumber(row.cached_input_tokens),
    costUsd: toNullableNumber(row.cost_usd),
    latencyMs: Number(row.latency_ms),
    status: row.status,
    errorType: row.error_type,
    createdAt: row.created_at,
  };
}
