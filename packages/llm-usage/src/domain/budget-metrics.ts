// Callback port for budget-guard counters (spec-shared-memory.md P4-D10). No OTel import here:
// the composition root adapts these to real counters. Both arguments are closed enums, never
// a tenant id, so the counters stay low-cardinality.

export type BudgetJob = "observations" | "reflect";

/** Why a guard refused the next model call. `spend_unreadable` is the fail-closed answer to a
 * ledger read error (the guard never guesses that spend is fine). */
export type BudgetStopReason = "period_limit" | "run_token_cap" | "unpriced_no_cap" | "unpriced_limit" | "spend_unreadable";

export type BudgetCheckDecision = "ok" | "stop";

export interface BudgetMetrics {
  budgetStop(job: BudgetJob, reason: BudgetStopReason): void;
  /** The alert threshold was crossed (at most once per process per tenant and period window: the dedupe is in memory, so a restart can alert again). */
  budgetAlert(job: BudgetJob): void;
  /** Denominator for the stop counters: every pre-call check, by outcome. */
  budgetCheck(job: BudgetJob, decision: BudgetCheckDecision): void;
  /** An unpriced period let a call through on the token cap alone: no money limit was enforced. */
  budgetUnpricedOk(job: BudgetJob): void;
  /** Seconds spent reading the ledger for one check. */
  budgetCheckDuration(job: BudgetJob, seconds: number): void;
}

export const noopBudgetMetrics: BudgetMetrics = {
  budgetStop: () => { /* noop */ },
  budgetAlert: () => { /* noop */ },
  budgetCheck: () => { /* noop */ },
  budgetUnpricedOk: () => { /* noop */ },
  budgetCheckDuration: () => { /* noop */ },
};

/** Structured log sink; tenant ids and figures belong here, never on a metric label. Never pass free text from a tenant. */
export interface BudgetLogger {
  warn(event: string, fields: Record<string, unknown>): void;
  error(event: string, fields: Record<string, unknown>): void;
  info(event: string, fields: Record<string, unknown>): void;
}
