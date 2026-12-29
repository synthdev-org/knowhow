// Pure budget primitive for background LLM jobs (spec-shared-memory.md P4-D4). The caller passes the
// limit on every check (read from the tenant's settings row at run time, never env), so a changed
// limit applies on the very next check. Spend comes only from the llm-usage ledger.

import type { BudgetJob, BudgetLogger, BudgetMetrics, BudgetStopReason } from "../domain/budget-metrics.js";
import { noopBudgetMetrics } from "../domain/budget-metrics.js";
import type { CallSite } from "../domain/call-site.js";
import { assertValidUsageRange, type UsageQuery, type UsageSummaryRow } from "../domain/usage-query.js";

/** The one list of observations call sites: the guard enforces on it and the admin spend readout shows it. */
export const OBSERVATION_CALL_SITES: readonly CallSite[] = ["observations_grouping", "observations_belief"];
/** Reflect's call sites (plan-memory-reflect.md Phase 2): the `reflect` guard and the reflect readout count only these, so wiki Ask and observations spend never move it. */
export const REFLECT_CALL_SITES: readonly CallSite[] = ["memory_reflect"];
const MICRO = 1_000_000;

export interface ObservationsSpend {
  /** Sum of the priced rows in micro-USD (each row rounded); a lower bound when `unpriced`. */
  lowerBoundMicroUsd: number;
  /** true when a row that made calls has no price: NULL is never counted as 0. */
  unpriced: boolean;
  inputTokens: number;
  outputTokens: number;
  callCount: number;
}

/** Folds a `groupBy: "call_site"` summary into observations spend; shared by the guard and the readout so they cannot drift. */
export function summarizeObservationsSpend(rows: readonly UsageSummaryRow[], sites: readonly CallSite[] = OBSERVATION_CALL_SITES): ObservationsSpend {
  const out: ObservationsSpend = { lowerBoundMicroUsd: 0, unpriced: false, inputTokens: 0, outputTokens: 0, callCount: 0 };
  for (const r of rows) {
    if (!(sites as readonly string[]).includes(r.groupKey)) continue;
    out.inputTokens += r.inputTokens;
    out.outputTokens += r.outputTokens;
    out.callCount += r.callCount;
    if (r.costUsd === null) {
      if (r.callCount > 0) out.unpriced = true;
    } else {
      out.lowerBoundMicroUsd += Math.round(r.costUsd * MICRO);
    }
  }
  return out;
}

export type BudgetPeriod = "daily" | "monthly";

export interface BudgetCheckInput {
  tenantId: string;
  /** Integer micro-USD; null means no money limit (token cap still applies). */
  limitMicroUsd: number | null;
  period: BudgetPeriod;
  /** Per-run token cap; null means none (then an unpriced period stops the run). With a money limit set, an unpriced period stops the run regardless. */
  perRunTokenCap: number | null;
  runTokensSoFar: number;
  /** 1-99; fires once per tenant and period window when spend reaches it. The once-only memory is in-process (best-effort: a restart or a second replica can repeat an alert). */
  alertPct?: number | null;
}

export type BudgetDecision =
  | { kind: "ok"; spendMicroUsd: number | null; alert?: { percent: number; spendMicroUsd: number } }
  | { kind: "stop"; reason: BudgetStopReason };

/** UTC start of the current day or month. */
export function periodStart(now: Date, period: BudgetPeriod): Date {
  return period === "daily"
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export class BudgetGuard {
  /** Keys are `tenant|period|windowStart`; entries for windows before the current one are pruned on each check. */
  private readonly alerted = new Set<string>();

  constructor(
    private readonly usage: Pick<UsageQuery, "summarize">,
    private readonly clock: () => Date,
    private readonly metrics: BudgetMetrics = noopBudgetMetrics,
    private readonly job: BudgetJob = "observations",
    private readonly logger?: BudgetLogger,
    private readonly timer: () => number = () => performance.now(),
  ) {}

  /** Call before every model call. Re-reads spend each time (in-flight calls may overshoot by at most
   * the concurrency cap times one call). */
  async checkBeforeCall(input: BudgetCheckInput): Promise<BudgetDecision> {
    const d = await this.decide(input);
    this.metrics.budgetCheck(this.job, d.kind);
    return d;
  }

  private async decide(input: BudgetCheckInput): Promise<BudgetDecision> {
    if (input.perRunTokenCap !== null && input.runTokensSoFar >= input.perRunTokenCap) {
      return this.stop("run_token_cap", input);
    }
    const now = this.clock();
    const from = periodStart(now, input.period).toISOString();
    const range = { from, to: now.toISOString() };
    let spend: ObservationsSpend;
    const t0 = this.timer();
    try {
      assertValidUsageRange(range);
      spend = summarizeObservationsSpend(await this.usage.summarize(input.tenantId, { ...range, groupBy: "call_site" }), this.job === "reflect" ? REFLECT_CALL_SITES : OBSERVATION_CALL_SITES);
    } catch (error) {
      this.logger?.error("memory.budget_spend_unreadable", { tenantId: input.tenantId, job: this.job, errorClass: error instanceof Error ? error.name : "unknown", message: error instanceof Error ? error.message : String(error) });
      return this.stop("spend_unreadable", input);
    } finally {
      this.metrics.budgetCheckDuration(this.job, (this.timer() - t0) / 1000);
    }
    // The priced rows are a certain lower bound, so a limit already crossed stops the run even when another row is unpriced.
    if (input.limitMicroUsd !== null && spend.lowerBoundMicroUsd >= input.limitMicroUsd) {
      return this.stop("period_limit", input, spend.lowerBoundMicroUsd);
    }
    if (spend.unpriced) {
      // A money limit cannot be enforced on an unpriced period: fail closed. Without a limit the token cap is the guard.
      if (input.limitMicroUsd !== null) return this.stop("unpriced_limit", input);
      if (input.perRunTokenCap === null) return this.stop("unpriced_no_cap", input);
      this.metrics.budgetUnpricedOk(this.job);
      this.logger?.warn("memory.budget_unpriced_ok", { tenantId: input.tenantId, job: this.job, perRunTokenCap: input.perRunTokenCap });
      return { kind: "ok", spendMicroUsd: null };
    }
    const spendMicro = spend.lowerBoundMicroUsd;
    const decision: BudgetDecision = { kind: "ok", spendMicroUsd: spendMicro };
    const pct = input.alertPct;
    if (pct && input.limitMicroUsd !== null && spendMicro * 100 >= input.limitMicroUsd * pct) {
      const key = `${input.tenantId}|${input.period}|${from}`;
      if (!this.alerted.has(key)) {
        const prefix = `${input.tenantId}|${input.period}|`;
        for (const k of this.alerted) if (k.startsWith(prefix) && k < key) this.alerted.delete(k); // older windows of this tenant and period
        this.alerted.add(key);
        decision.alert = { percent: pct, spendMicroUsd: spendMicro };
        this.metrics.budgetAlert(this.job);
        this.logger?.info("memory.budget_alert", { tenantId: input.tenantId, job: this.job, percent: pct, spendMicroUsd: spendMicro, period: input.period });
      }
    }
    return decision;
  }

  private stop(reason: BudgetStopReason, input: BudgetCheckInput, spendMicroUsd?: number): BudgetDecision {
    this.metrics.budgetStop(this.job, reason);
    this.logger?.warn("memory.budget_stop", { tenantId: input.tenantId, job: this.job, reason, spendMicroUsd: spendMicroUsd ?? null, limitMicroUsd: input.limitMicroUsd, period: input.period, runTokensSoFar: input.runTokensSoFar, perRunTokenCap: input.perRunTokenCap });
    return { kind: "stop", reason };
  }
}

export type GuardedResult<T> = { ran: true; value: T } | { ran: false; reason: BudgetStopReason | "already_stopped" };

/** Bounded-concurrency runner: at most `size` calls in flight, and after the first stop it admits no more.
 * The check runs after a slot is won, so a call that waited in the queue is re-checked against fresh spend. */
export class GuardedRunner {
  private free: number;
  private readonly waiters: Array<() => void> = [];
  private stopped: BudgetStopReason | null = null;

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 1) throw new Error(`concurrency must be a positive integer, got ${size}`);
    this.free = size;
  }

  get stopReason(): BudgetStopReason | null {
    return this.stopped;
  }

  async run<T>(check: () => Promise<BudgetDecision>, fn: () => Promise<T>): Promise<GuardedResult<T>> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      if (this.stopped) return { ran: false, reason: "already_stopped" };
      const d = await check();
      if (d.kind === "stop") {
        this.stopped = d.reason;
        return { ran: false, reason: d.reason };
      }
      return { ran: true, value: await fn() };
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.free++;
    }
  }
}
