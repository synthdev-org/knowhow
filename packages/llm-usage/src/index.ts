// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches llm-usage/ only through
// these names, never by deep-importing a file under domain/, app/, or
// adapters/.

export type { CallSite } from "./domain/call-site.js";
export { CALL_SITES } from "./domain/call-site.js";
export type { LlmCallContext } from "./domain/llm-call-context.js";
export type { TokenUsage } from "./domain/token-usage.js";
export type { UsageEntry, UsageRecorder } from "./domain/usage-recorder.js";
export type {
  ListUsageEntriesOpts,
  TotalCostResult,
  UsageEntryFilters,
  UsageEntryPage,
  UsageLogEntry,
  UsageQuery,
  UsageRangeOpts,
  UsageStatus,
  UsageSummaryGroupBy,
  UsageSummaryOpts,
  UsageSummaryRow,
} from "./domain/usage-query.js";
export {
  MAX_USAGE_ENTRIES_LIMIT,
  MAX_USAGE_RANGE_MS,
  MalformedCursorError,
  UsageEntriesLimitExceededError,
  UsageRangeExceededError,
  USAGE_STATUSES,
  USAGE_SUMMARY_GROUP_BYS,
} from "./domain/usage-query.js";
// Exported so HTTP adapters (accounts/adapters/http/llm-usage-handlers.ts)
// can distinguish a suspended/offboarding/not-found tenant from a generic
// failure instead of collapsing both into the same catch-all response
// (code-review finding — mirrors indexing/'s own `export { TenantUnusableError }`).
export { TenantUnusableError } from "./app/tenant-usability.js";
export type { PricingRow } from "./domain/pricing.js";
export { computeCostUsd, selectEffectivePricing } from "./domain/pricing.js";

export { RecordUsage, type RecordUsageInput } from "./app/record-usage.js";
export { GetUsageSummary } from "./app/get-usage-summary.js";
export { GetTotalCost } from "./app/get-total-cost.js";
export { ListUsageEntries } from "./app/list-usage-entries.js";

export { PgUsageRecorder } from "./adapters/postgres/pg-usage-recorder.js";
export { PgUsageQuery } from "./adapters/postgres/pg-usage-query.js";
export type { PgConnection, PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";

export { BudgetGuard, GuardedRunner, OBSERVATION_CALL_SITES, REFLECT_CALL_SITES, periodStart, summarizeObservationsSpend } from "./app/budget-guard.js";
export type { BudgetCheckInput, BudgetDecision, BudgetPeriod, GuardedResult, ObservationsSpend } from "./app/budget-guard.js";
export type { BudgetCheckDecision, BudgetJob, BudgetLogger, BudgetMetrics, BudgetStopReason } from "./domain/budget-metrics.js";
export { noopBudgetMetrics } from "./domain/budget-metrics.js";
