import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { createSyncMetrics } from "../sync-observability.js";

describe("createSyncMetrics", () => {
  it("records each event on its instrument with bounded labels", () => {
    const recorded: unknown[][] = [];
    const instrument = (name: string) => ({
      add: (value: number, labels: object) => recorded.push([name, value, labels]),
      record: (value: number, labels: object) => recorded.push([name, value, labels]),
    });
    const metrics = createSyncMetrics({ createCounter: instrument, createHistogram: instrument } as unknown as Meter);

    metrics.syncRun("notion", "ok");
    metrics.sweep("notion", "clean", 5);
    metrics.sweepDeleted("notion");
    metrics.instanceSourceError?.();
    metrics.document?.("notion", "failed");
    metrics.documentFailure?.("notion", "transient");
    metrics.documentStatusWriteFailure?.("notion", "clear");

    expect(recorded).toEqual([
      ["connectors_sync_runs_total", 1, { source: "notion", outcome: "ok" }],
      ["connectors_sweeps_total", 1, { source: "notion", result: "clean" }],
      ["connectors_sweep_duration_ms", 5, { source: "notion", result: "clean" }],
      ["connectors_sweep_deletes_total", 1, { source: "notion" }],
      ["connectors_runtime_instance_source_errors_total", 1, undefined],
      ["connectors_documents_total", 1, { source: "notion", outcome: "failed" }],
      ["connectors_document_failures_total", 1, { source: "notion", error_class: "transient" }],
      ["connectors_document_status_write_failures_total", 1, { source: "notion", op: "clear" }],
    ]);
  });
});
