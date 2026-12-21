// What the kernel reports about its own runs. Plain callbacks, so this module
// stays free of any metrics SDK; the composition root supplies the instruments.
// Labels are bounded on purpose: never a tenant or container id.

export type SyncRunOutcome = "ok" | "document_error" | "rate_limited" | "budget_exhausted" | "rescheduled" | "quarantined";

export type SweepResultLabel = "clean" | "deletes_skipped" | "failed";

export interface SyncMetrics {
  syncRun(source: string, outcome: SyncRunOutcome): void;
  sweep(source: string, result: SweepResultLabel, durationMs: number): void;
  sweepDeleted(source: string): void;
  /** The instance source failed and a last-good/fallback list was used. */
  instanceSourceError?(): void;
}
