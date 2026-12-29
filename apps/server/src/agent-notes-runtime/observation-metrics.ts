// Observations-job and memory-costing instruments (split from agent-notes-metrics.ts, which re-exports them). Closed enums, no tenant label.
import type { Counter as OtelCounter, Meter } from "@opentelemetry/api";

import type { ObservationCallSite, ObservationDropReason, ObservationGroupResult, ObservationMetrics, ObservationRejectReason, ObservationRunOutcome, ObservationsTickMetrics, ObservationStage } from "@knowhow/agent-notes";
import { MEMORY_COSTING_FIELDS, MODEL_TIERS, type ModelTier } from "@knowhow/indexing";
import type { MemoryCostingHttpMetrics, MemoryCostingOutcome, MemoryCostingRoute } from "@knowhow/accounts";
import type { BudgetJob, BudgetMetrics, BudgetStopReason } from "@knowhow/llm-usage";

/** A "last finished at" gauge: absent until the setter runs once (a restart clears it), so alert on a stale value, not on 0. */
export function createLastSeenGauge(meter: Meter, name: string, description: string): (epochSeconds: number) => void {
  let last = 0;
  meter.createObservableGauge(name, { description, unit: "s" }).addCallback((r) => {
    if (last > 0) r.observe(last);
  });
  return (epochSeconds) => {
    last = epochSeconds;
  };
}

export const BUDGET_JOBS = ["observations", "reflect"] as const satisfies readonly BudgetJob[];
export const BUDGET_STOP_REASONS = ["period_limit", "run_token_cap", "unpriced_no_cap", "unpriced_limit", "spend_unreadable"] as const satisfies readonly BudgetStopReason[];

export const COSTING_ROUTES = ["get", "put", "spend"] as const satisfies readonly MemoryCostingRoute[];
export const COSTING_OUTCOMES = ["ok", "validation", "forbidden", "unauthenticated", "unavailable"] as const satisfies readonly MemoryCostingOutcome[];
export const COSTING_STORE_OPS = ["get", "set", "resolve"] as const;
export type CostingStoreOp = (typeof COSTING_STORE_OPS)[number];

export interface MemoryCostingInstruments extends BudgetMetrics, MemoryCostingHttpMetrics {
  /** `memory_settings_changed_total{field}`: one per changed field of the costing settings. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  settingsChanged(field: string): void;
  /** `memory_costing_updates_total`: one per successful settings update (the real change count). */
  updated(): void;
  /** `memory_spend_readout_unpriced_total`: a spend readout was a lower bound because a row has no price. */
  spendReadoutUnpriced(): void;
  /** `memory_costing_store_errors_total{op}` and `memory_costing_store_duration_seconds{op}`. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  storeCall(op: CostingStoreOp, seconds: number, failed: boolean): void;
}

/** Budget and settings counters for the observations job (spec-shared-memory.md P4-D10). Closed enums, no tenant label, seeded at 0. */
export function createMemoryCostingInstruments(meter: Meter): MemoryCostingInstruments {
  const budgetStop = meter.createCounter("memory_budget_stop_total", { description: "A background memory job's budget guard refused the next model call, by job and reason (period_limit is the spend limit being reached)." });
  const changed = meter.createCounter("memory_settings_changed_total", { description: "Memory costing settings changed by an admin, by field (one per field edited, not per request)." });
  const updates = meter.createCounter("memory_costing_updates_total", { description: "Memory costing settings updates that succeeded (one per request)." });
  const alerts = meter.createCounter("memory_budget_alert_total", { description: "A tenant crossed its budget alert threshold, by job. At most once per process per tenant and period window (in-memory dedupe): a restart can alert again." });
  const checks = meter.createCounter("memory_budget_checks_total", { description: "Budget guard checks before a model call, by job and decision (ok, stop): the denominator of the stop counters." });
  const unpricedOk = meter.createCounter("memory_budget_unpriced_ok_total", { description: "Model calls admitted on the token cap alone because the period had an unpriced row (no money limit enforced), by job." });
  const checkDuration = meter.createHistogram("memory_budget_check_duration_seconds", {
    description: "Seconds the budget guard spent reading the ledger before a model call, by job.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.001, 0.005, 0.025, 0.1, 0.5, 2, 10] },
  });
  const requests = meter.createCounter("memory_costing_requests_total", { description: "Memory costing admin route responses, by route (get, put, spend) and outcome." });
  const unpricedReadout = meter.createCounter("memory_spend_readout_unpriced_total", { description: "Spend readouts shown as a lower bound because an observations row has no price." });
  const storeErrors = meter.createCounter("memory_costing_store_errors_total", { description: "Memory costing settings store calls that failed, by op (get, set, resolve)." });
  const storeDuration = meter.createHistogram("memory_costing_store_duration_seconds", {
    description: "Seconds per memory costing settings store call, by op.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.001, 0.005, 0.025, 0.1, 0.5, 2] },
  });
  for (const job of BUDGET_JOBS) {
    alerts.add(0, { job });
    unpricedOk.add(0, { job });
    for (const decision of ["ok", "stop"] as const) checks.add(0, { job, decision });
  }
  for (const job of BUDGET_JOBS) for (const reason of BUDGET_STOP_REASONS) budgetStop.add(0, { job, reason });
  for (const field of MEMORY_COSTING_FIELDS) changed.add(0, { field });
  for (const route of COSTING_ROUTES) for (const outcome of COSTING_OUTCOMES) requests.add(0, { route, outcome });
  for (const op of COSTING_STORE_OPS) storeErrors.add(0, { op });
  updates.add(0);
  unpricedReadout.add(0);
  return {
    budgetStop: (job, reason) => { budgetStop.add(1, { job, reason }); },
    budgetAlert: (job) => { alerts.add(1, { job }); },
    budgetCheck: (job, decision) => { checks.add(1, { job, decision }); },
    budgetUnpricedOk: (job) => { unpricedOk.add(1, { job }); },
    budgetCheckDuration: (job, seconds) => { checkDuration.record(seconds, { job }); },
    settingsChanged: (field) => { changed.add(1, { field }); },
    updated: () => { updates.add(1); },
    request: (route, outcome) => { requests.add(1, { route, outcome }); },
    spendReadoutUnpriced: () => { unpricedReadout.add(1); },
    storeCall: (op, seconds, failed) => {
      storeDuration.record(seconds, { op });
      if (failed) storeErrors.add(1, { op });
    },
  };
}

// Observations job (plan-agent-memory.md Phase 5, P5-7). Closed enums, no tenant, owner or note label; every series seeded at 0.
type ObservationRunLabel = "ok" | "stopped_budget" | "error" | "skipped_disabled" | "skipped_interval";
const OBSERVATION_RUN_LABELS: readonly ObservationRunLabel[] = ["ok", "stopped_budget", "error", "skipped_disabled", "skipped_interval"];
function observationRunLabel(outcome: ObservationRunOutcome): ObservationRunLabel {
  switch (outcome) {
    case "completed":
      return "ok";
    case "budget_stopped":
      return "stopped_budget";
    default:
      return outcome;
  }
}
export const OBSERVATION_CALL_SITE_LABELS = ["observations_grouping", "observations_belief"] as const satisfies readonly ObservationCallSite[];
export const OBSERVATION_GROUP_RESULTS = ["skipped_unchanged", "written", "deleted", "rejected", "refused_visibility", "discarded", "truncated"] as const satisfies readonly ObservationGroupResult[];
export const OBSERVATION_DROP_REASONS = ["forgotten", "disputed", "expired", "owner_gone", "visibility_changed", "group_gone"] as const satisfies readonly ObservationDropReason[];
export const OBSERVATION_REJECT_REASONS = ["schema", "secret", "injection", "size", "evidence"] as const satisfies readonly ObservationRejectReason[];
export const OBSERVATION_STAGES = ["settings", "corpus", "beliefs_list", "grouping", "upsert", "delete", "recorder"] as const satisfies readonly ObservationStage[];
export const OBSERVATION_DURATION_OUTCOMES = ["ok", "stopped_budget", "error"] as const;
export const OBSERVATION_TICK_OUTCOMES = ["ok", "skipped_overlap", "list_failed"] as const;
export const OBSERVATION_TICK_ERROR_WHERES = ["list", "tenant"] as const;

export interface ObservationInstruments extends ObservationMetrics, ObservationsTickMetrics {
  /** `memory_observations_llm_calls_total{call_site,outcome,tier}`, the call duration, and (on ok) the estimated tokens by call site. */
  llmCall(callSite: ObservationCallSite, outcome: "ok" | "error", tier: ModelTier, seconds: number, tokens: number): void;
  /** `memory_observations_last_success_timestamp_seconds`: the last run that completed (not skipped, errored or budget-stopped). */
  observationsLastSuccess(epochSeconds: number): void;
  /** The per-run token histogram (the run's cost in tokens; money lives in the usage ledger). Notes read are the `memory_observations_corpus_notes` histogram. */
  runFinished(tokens: number): void;
}

interface ObservationCounters {
  runs: OtelCounter;
  callTokens: OtelCounter;
  calls: OtelCounter;
  stageErrors: OtelCounter;
  groups: OtelCounter;
  dropped: OtelCounter;
  rejected: OtelCounter;
  ticks: OtelCounter;
  tickErrors: OtelCounter;
}

function seedObservationCounters({ runs, callTokens, calls, stageErrors, groups, dropped, rejected, ticks, tickErrors }: ObservationCounters): void {
  const seeds: readonly (readonly [OtelCounter, string, readonly string[]])[] = [
    [runs, "outcome", OBSERVATION_RUN_LABELS],
    [callTokens, "call_site", OBSERVATION_CALL_SITE_LABELS],
    [stageErrors, "stage", OBSERVATION_STAGES],
    [groups, "result", OBSERVATION_GROUP_RESULTS],
    [dropped, "reason", OBSERVATION_DROP_REASONS],
    [rejected, "reason", OBSERVATION_REJECT_REASONS],
    [ticks, "outcome", OBSERVATION_TICK_OUTCOMES],
    [tickErrors, "where", OBSERVATION_TICK_ERROR_WHERES],
  ];
  for (const [counter, label, values] of seeds) for (const value of values) counter.add(0, { [label]: value });
  for (const call_site of OBSERVATION_CALL_SITE_LABELS) for (const outcome of ["ok", "error"]) for (const tier of MODEL_TIERS) calls.add(0, { call_site, outcome, tier });
}

export function createObservationInstruments(meter: Meter): ObservationInstruments {
  const runs = meter.createCounter("memory_observations_runs_total", { description: "Observations job per-tenant runs, by outcome (ok, stopped_budget, error, skipped_disabled, skipped_interval)." });
  const duration = meter.createHistogram("memory_observations_run_duration_seconds", { description: "Seconds per observations job run that did work, by outcome (ok, stopped_budget, error); skipped runs are not recorded.", unit: "s", advice: { explicitBucketBoundaries: [0.1, 1, 5, 30, 120, 600, 1800] } });
  const callDuration = meter.createHistogram("memory_observations_llm_call_duration_seconds", { description: "Seconds per observations model call, by call site and outcome (ok, error).", unit: "s", advice: { explicitBucketBoundaries: [0.5, 1, 2.5, 5, 10, 30, 60, 120] } });
  const callTokens = meter.createCounter("memory_observations_tokens_total", { description: "Estimated tokens (about 4 characters each) of successful observations model calls, by call site. The usage ledger holds the actuals.", unit: "{token}" });
  const corpusNotes = meter.createHistogram("memory_observations_corpus_notes", { description: "Notes in the corpus a run read; a tenant outgrowing the single-pass design shows here.", advice: { explicitBucketBoundaries: [10, 50, 200, 1000, 5000, 20000] } });
  const stageErrors = meter.createCounter("memory_observations_stage_errors_total", { description: "Run failures by stage (settings, corpus, beliefs_list, grouping, upsert, delete, recorder). A recorder failure means the min-interval throttle did not advance." });
  const tickDuration = meter.createHistogram("memory_observations_tick_duration_seconds", { description: "Seconds per observations scheduler tick (compare with the tick interval to see headroom before skipped_overlap).", unit: "s", advice: { explicitBucketBoundaries: [0.1, 1, 5, 30, 120, 600, 1800] } });
  const tickTenants = meter.createHistogram("memory_observations_tenants_per_tick", { description: "Tenants walked per observations scheduler tick.", advice: { explicitBucketBoundaries: [1, 5, 20, 100, 500] } });
  const calls = meter.createCounter("memory_observations_llm_calls_total", { description: "Observations model calls, by call site, outcome (ok, error) and model tier." });
  const groups = meter.createCounter("memory_observations_groups_total", { description: "Observations belief groups, by result (skipped_unchanged, written, deleted, rejected; refused_visibility is a model breaking the visibility partition and should stay 0; discarded is a cluster under two refs; truncated is a cluster cut by clusterSizeCap)." });
  const dropped = meter.createCounter("memory_observations_evidence_dropped_total", { description: "Evidence notes dropped from a belief, by reason (forgotten, disputed, expired, owner_gone, visibility_changed, group_gone). Unit: one (belief, note) pair, counted once when the belief is removed." });
  const rejected = meter.createCounter("memory_observations_rejected_total", { description: "Model replies rejected by the belief output validator, by reason." });
  const tokens = meter.createHistogram("memory_observations_run_tokens", { description: "Estimated tokens spent per observations run that made model calls.", advice: { explicitBucketBoundaries: [1000, 5000, 20000, 100000, 500000, 2000000] } });
  const ticks = meter.createCounter("memory_observations_ticks_total", { description: "Observations scheduler ticks, by outcome (ok, skipped_overlap, list_failed)." });
  const tickErrors = meter.createCounter("memory_observations_tick_errors_total", { description: "Observations scheduler errors, by where (list, tenant)." });
  const observationsLastSuccess = createLastSeenGauge(meter, "memory_observations_last_success_timestamp_seconds", "Unix time of the last observations run that completed; absent until the first one in this process (a restart clears it), so alert on a stale value, not on 0.");
  const observationsLastTick = createLastSeenGauge(meter, "memory_observations_last_tick_timestamp_seconds", "Unix time of the last finished observations scheduler tick; absent until the first one in this process.");
  seedObservationCounters({ runs, callTokens, calls, stageErrors, groups, dropped, rejected, ticks, tickErrors });
  return {
    run: (outcome) => { runs.add(1, { outcome: observationRunLabel(outcome) }); },
    duration: (seconds, outcome) => { duration.record(seconds, { outcome: observationRunLabel(outcome) }); },
    corpusSize: (n) => { corpusNotes.record(n); },
    stageError: (stage) => { stageErrors.add(1, { stage }); },
    group: (result) => { groups.add(1, { result }); },
    evidenceDropped: (reason, count) => { dropped.add(count, { reason }); },
    rejected: (reason) => { rejected.add(1, { reason }); },
    llmCall: (call_site, outcome, tier, seconds, tokens) => {
      calls.add(1, { call_site, outcome, tier });
      callDuration.record(seconds, { call_site, outcome });
      if (outcome === "ok") callTokens.add(tokens, { call_site });
    },
    observationsLastSuccess,
    observationsTickShape: (seconds, tenants) => {
      tickDuration.record(seconds);
      tickTenants.record(tenants);
    },
    runFinished: (t) => {
      if (t > 0) tokens.record(t);
    },
    observationsTick: (outcome) => { ticks.add(1, { outcome }); },
    observationsTickError: (where) => { tickErrors.add(1, { where }); },
    observationsLastTick,
  };
}

export type ObservationsSchedulerState = "running" | "idle_listener_off";

/** `memory_observations_scheduler_info{state}` = 1, so a dashboard can tell an idle observations scheduler from a dead one. */
export function observationsSchedulerState(config: { enabled: boolean }): ObservationsSchedulerState {
  return config.enabled ? "running" : "idle_listener_off";
}

export function registerObservationsSchedulerInfo(meter: Meter, state: ObservationsSchedulerState): void {
  meter.createObservableGauge("memory_observations_scheduler_info", { description: "Constant 1; the state label says whether the observations scheduler is running or idle (listener flag off)." }).addCallback((r) => { r.observe(1, { state }); });
}
