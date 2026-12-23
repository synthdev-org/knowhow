// In-flight sync registry ports (docs/specs/spec-activity.md). Plain data only.
// The recorder is written by SyncContainer; the reader feeds the admin activity view.

export interface SyncRunStart {
  readonly tenantId: string;
  readonly connectorInstance: string;
  readonly containerKey: string;
  readonly source: string;
  readonly mode: "incremental" | "full";
  readonly cadence: "fetch" | "sweep";
  /** ISO UTC. */
  readonly startedAt: string;
}

export interface SyncActivityRecorder {
  /** Returns an opaque run id for pageDelivered/end. */
  begin(run: SyncRunStart): string;
  pageDelivered(runId: string): void;
  /** One document finished (indexed/deleted, or failed). Counts it and marks progress. */
  // eslint-disable-next-line no-unused-vars -- parameter name in a type signature, not a variable
  documentProcessed(runId: string, outcome: "delivered" | "failed"): void;
  /** Idempotent. */
  end(runId: string): void;
}

/** No tenantId: the reader is tenant-scoped by argument. */
export interface SyncActivityEntry {
  readonly connectorInstance: string;
  readonly containerKey: string;
  readonly source: string;
  readonly mode: "incremental" | "full";
  readonly cadence: "fetch" | "sweep";
  readonly startedAt: string;
  readonly pagesDeliveredThisRun: number;
  readonly documentsDelivered: number;
  readonly documentsFailed: number;
  /** ISO UTC: last sign of life (run start, then each page/document). */
  readonly lastProgressAt: string;
}

export interface SyncActivityReader {
  listInFlight(tenantId: string, now: Date): SyncActivityEntry[];
}
