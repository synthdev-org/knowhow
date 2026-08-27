// Driven port backing the two narrow read use cases (architecture rule 14 —
// "several narrow ports, one per real consumer relationship" — this is the
// read-side arm, distinct from the write-side `UsageRecorder` port; no
// consumer of either app use case exists yet, built anyway per
// docs/plans/plan-phase-1.md "2. llm-usage/").
//
// JUDGMENT CALL: neither the plan nor spec-llm-observability.md names this
// port explicitly (it only fixes `GetUsageSummary`/`GetTotalCost`'s
// signatures) — `UsageQuery` is introduced here, symmetric with
// `UsageRecorder`, so the app use cases below depend on a domain-owned
// interface (architecture rule 3) rather than reaching into
// `adapters/postgres` directly.
//
// `listEntries` (docs/specs/spec-llm-usage-dashboard.md Decision 1,
// docs/plans/plan-llm-usage-dashboard.md WP1) is a later addition to this
// same port — a new method, not a new port, per architecture rule 14's "one
// port per real consumer relationship" (the drill-down table and the CSV
// export are the same `llm-usage/app` -> `accounts/app` consumer
// relationship `summarize`/`totalCost` already serve, just row-level instead
// of aggregate).

import type { CallSite } from "./call-site.js";

/** Value-level mirror of `UsageSummaryOpts.groupBy`, exported for the same
 * reason `CALL_SITES` is (code-review finding — `accounts/adapters/http/
 * llm-usage-handlers.ts` had hand-copied its own `GROUP_BYS`/`STATUSES`
 * arrays for wire-value validation instead of importing these, the one
 * place in that file left inconsistent after `CALL_SITES` was fixed the
 * same way). */
export type UsageSummaryGroupBy = "provider" | "model" | "call_site" | "day";
export const USAGE_SUMMARY_GROUP_BYS: readonly UsageSummaryGroupBy[] = ["provider", "model", "call_site", "day"];

/** Value-level mirror of `UsageEntryFilters.status`/`UsageLogEntry.status` —
 * same rationale as `USAGE_SUMMARY_GROUP_BYS` above. */
export type UsageStatus = "success" | "error";
export const USAGE_STATUSES: readonly UsageStatus[] = ["success", "error"];

export interface UsageRangeOpts {
  /** ISO timestamp, inclusive lower bound. */
  from: string;
  /** ISO timestamp, exclusive upper bound. */
  to: string;
}

/** Decision 4's hard maximum span — 90 days, in milliseconds. Imported
 * directly by `accounts/adapters/http/llm-usage-handlers.ts` (a former local
 * `MAX_RANGE_MS` alias there was removed as redundant, code-review finding),
 * but enforced here too: `MAX_USAGE_ENTRIES_LIMIT`'s own
 * doc comment already states the port-level-enforcement rationale this
 * exact case needed — "the port itself must refuse ... not just [rely on]
 * the UI/HTTP layer happening to never ask for one" — and until now that
 * reasoning had only actually been applied to the page-size cap, leaving
 * the date-range cap enforced solely in the HTTP adapter, bypassable by any
 * other in-process caller of `GetUsageSummary`/`GetTotalCost`/
 * `ListUsageEntries` (a CLI, a job, a second HTTP surface). */
export const MAX_USAGE_RANGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Thrown by `GetUsageSummary`/`GetTotalCost`/`ListUsageEntries` (llm-usage/
 * app) when `to - from` exceeds `MAX_USAGE_RANGE_MS`, or `to < from`. The
 * HTTP layer (accounts/adapters/http) maps this to a `400`, the same
 * enforcement shape already used for `UsageEntriesLimitExceededError`. */
export class UsageRangeExceededError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`requested range ${from}..${to} exceeds the allowed span of ${MAX_USAGE_RANGE_MS}ms or is inverted`);
    this.name = "UsageRangeExceededError";
  }
}

/** Shared range-validation used by every read use case below — pure, so it
 * runs before any tenant resolve or query, matching
 * `UsageEntriesLimitExceededError`'s same fail-fast-on-invalid-input
 * ordering. */
export function assertValidUsageRange(opts: UsageRangeOpts): void {
  const fromMs = Date.parse(opts.from);
  const toMs = Date.parse(opts.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs || toMs - fromMs > MAX_USAGE_RANGE_MS) {
    throw new UsageRangeExceededError(opts.from, opts.to);
  }
}

export interface UsageSummaryOpts extends UsageRangeOpts {
  groupBy: UsageSummaryGroupBy;
}

export interface UsageSummaryRow {
  /** The provider/model/call_site/day value this row covers. */
  groupKey: string;
  inputTokens: number;
  outputTokens: number;
  /** `null` only if no pricing row covered every call in this group —
   * never silently zero (spec-llm-observability.md "Ports"). */
  costUsd: number | null;
  callCount: number;
  errorCount: number;
}

export interface TotalCostResult {
  totalCostUsd: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  callCount: number;
}

// Row-level read (Decision 1). Filters are all optional/independent and may
// be combined; `status`/`callSite` are closed unions (matching
// `llm_usage_log`'s own CHECK constraints and `CallSite`) so an invalid
// filter value is a type error, not a silently-ignored WHERE clause.
export interface UsageEntryFilters {
  provider?: string;
  model?: string;
  callSite?: CallSite;
  status?: UsageStatus;
}

export interface ListUsageEntriesOpts extends UsageRangeOpts {
  filters?: UsageEntryFilters;
  /** Cursor-paginated, same opaque-cursor convention as every other list
   * read in this system (spec-search.md's cursor pagination, ConflictsPanel's
   * existing UI pattern, indexing/'s `PgConflictAdmin.listConflicts`). */
  cursor?: string;
  limit: number;
}

export interface UsageLogEntry {
  id: string;
  provider: string;
  model: string;
  host: string;
  callSite: CallSite;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  status: UsageStatus;
  errorType: "timeout" | "rate_limited" | "malformed_json" | "provider_error" | null;
  createdAt: string; // ISO timestamp
}

export interface UsageEntryPage {
  entries: UsageLogEntry[];
  nextCursor: string | null;
}

/** Server-side cap on `ListUsageEntriesOpts.limit` (Assumption A9,
 * docs/plans/plan-llm-usage-dashboard.md). The PRD's own "≤50-row page"
 * framing is the reason `/llm-usage/entries` (Decision 3) is allowed to stay
 * unrate-limited — that reasoning only holds if the port itself refuses a
 * larger page, not just if the UI happens to never ask for one. */
export const MAX_USAGE_ENTRIES_LIMIT = 50;

/** Thrown by `ListUsageEntries` (llm-usage/app) when `opts.limit` is outside
 * `[1, MAX_USAGE_ENTRIES_LIMIT]`. The HTTP layer (accounts/adapters/http)
 * maps this to a `400`, the same enforcement shape Decision 4 already uses
 * for the 90-day date-range cap. Covers the lower bound too (code-review
 * finding) — the port must reject a non-positive `limit` itself rather than
 * relying solely on the HTTP layer's `/^[1-9][0-9]*$/` regex, since any
 * other in-process caller reaching this port bypasses that regex entirely. */
export class UsageEntriesLimitExceededError extends Error {
  constructor(readonly limit: number) {
    super(`requested limit ${limit} is outside the allowed range of 1 to ${MAX_USAGE_ENTRIES_LIMIT}`);
    this.name = "UsageEntriesLimitExceededError";
  }
}

/** Thrown by `PgUsageQuery.listEntries` (llm-usage/adapters/postgres) when
 * `opts.cursor` fails to decode as a well-formed `UsageEntryCursor` — a
 * client-input error, mapped to a `400` by the HTTP layer
 * (accounts/adapters/http) the same way `UsageEntriesLimitExceededError`
 * is, rather than falling through to the generic `503 unavailable` branch
 * a raw `JSON.parse` `SyntaxError` would otherwise hit. */
export class MalformedCursorError extends Error {
  constructor(readonly cursor: string) {
    super(`malformed UsageQuery.listEntries cursor: ${JSON.stringify(cursor)}`);
    this.name = "MalformedCursorError";
  }
}

export interface UsageQuery {
  summarize(tenantID: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]>;
  totalCost(tenantID: string, opts: UsageRangeOpts): Promise<TotalCostResult>;
  listEntries(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage>;
}
