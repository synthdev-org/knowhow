// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module/composition-root caller reaches
// reconciliation/ only through these names, never by deep-importing a file
// under domain/, app/, or adapters/.

export {
  ReconciliationSweep,
  type ReconciliationSweepDeps,
  type SweepSummary,
  type SweepDegradeEvent,
  type DispositionCounts,
} from "./app/reconciliation-sweep.js";

export {
  ReconciliationScheduler,
  nodeReconciliationIntervalTick,
  type ReconciliationSchedulerOptions,
  type ReconciliationRunner,
  type ScheduleReconciliationTick,
  type ScheduledReconciliationTick,
} from "./adapters/scheduler/reconciliation-scheduler.js";

// Domain-level exports — useful to a composition-root caller wiring
// RECONCILIATION_PRE_FILTER_THRESHOLD, and to any future caller that wants
// to score/validate independently of the full ReconciliationSweep use case.
export {
  scorePreFilterCandidate,
  meetsPreFilterThreshold,
  type PreFilterCandidateSignals,
  type PreFilterFactSignals,
} from "./domain/pre-filter.js";

export { validateJudgment, type JudgmentValidationResult } from "./domain/judgment-validation.js";
