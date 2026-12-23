// What the kernel reports about its own runs. Plain callbacks, so this module
// stays free of any metrics SDK; the composition root supplies the instruments.
// Labels are bounded on purpose: never a tenant or container id.

import type { ConnectorErrorClass } from "../domain/error-class.js";

export type SyncRunOutcome = "ok" | "document_error" | "rate_limited" | "budget_exhausted" | "rescheduled" | "quarantined";

export type SweepResultLabel = "clean" | "deletes_skipped" | "failed";

/* eslint-disable no-unused-vars -- parameter names in method signatures, not variables */
export interface SyncMetrics {
  syncRun(source: string, outcome: SyncRunOutcome): void;
  sweep(source: string, result: SweepResultLabel, durationMs: number): void;
  sweepDeleted(source: string): void;
  /** One document attempted by a sync run. Lets a dashboard graph the failure ratio the run-level outcome hides. */
  document?(source: string, outcome: "delivered" | "failed"): void;
  /** Why a document failed (error class only, never the message): transient AGE contention vs a real bug. */
  documentFailure?(source: string, errorClass: ConnectorErrorClass): void;
  /** The best-effort per-document status write failed and was swallowed, so the failing-documents list may be stale. */
  documentStatusWriteFailure?(source: string, op: "record" | "clear"): void;
  /** The instance source failed and a last-good/fallback list was used. */
  instanceSourceError?(): void;
}
/* eslint-enable no-unused-vars */
