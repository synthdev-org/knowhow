// OpenTelemetry instruments behind connectors/runtime's SyncMetrics.
import type { SyncMetrics } from "@knowhow/connectors-runtime";
import type { Meter } from "@opentelemetry/api";

/** A sweep of a large source takes hours; the SDK's default buckets stop at 10s. */
const SWEEP_BUCKETS_MS = [1_000, 10_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 21_600_000, 86_400_000];

export function createSyncMetrics(meter: Meter): SyncMetrics {
  const counter = (name: string, description: string) => meter.createCounter(name, { description });
  const runs = counter("connectors_sync_runs_total",
    "Container sync runs by how they ended.");
  const sweeps = counter("connectors_sweeps_total",
    "Whole-source sweeps by result; only a clean sweep applies deletes.");
  const deletes = counter("connectors_sweep_deletes_total",
    "Documents deleted by the whole-source sweep.");
  const instanceSourceErrors = counter("connectors_runtime_instance_source_errors_total",
    "Instance-source reads that failed and fell back to the last good (or env) list.");
  const documents = counter("connectors_documents_total",
    "Documents attempted by sync runs, by source and outcome; the failure ratio a run-level outcome hides.");
  const documentFailures = counter("connectors_document_failures_total",
    "Failed documents by error class: transient (AGE contention, expected to clear) vs persistent (needs a person).");
  const statusWriteFailures = counter("connectors_document_status_write_failures_total",
    "Swallowed per-document status writes; non-zero means the failing-documents list may be stale.");
  const duration = meter.createHistogram("connectors_sweep_duration_ms", {
    unit: "ms",
    description: "How long a whole-source sweep took.",
    advice: { explicitBucketBoundaries: SWEEP_BUCKETS_MS },
  });
  return {
    syncRun: (source, outcome) => {
      runs.add(1, { source, outcome });
    },
    sweep: (source, result, durationMs) => {
      sweeps.add(1, { source, result });
      duration.record(durationMs, { source, result });
    },
    sweepDeleted: (source) => {
      deletes.add(1, { source });
    },
    instanceSourceError: () => {
      instanceSourceErrors.add(1);
    },
    document: (source, outcome) => {
      documents.add(1, { source, outcome });
    },
    documentFailure: (source, errorClass) => {
      documentFailures.add(1, { source, error_class: errorClass });
    },
    documentStatusWriteFailure: (source, op) => {
      statusWriteFailures.add(1, { source, op });
    },
  };
}
