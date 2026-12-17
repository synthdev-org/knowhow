// Query-activity ports (spec-activity.md). The write port takes only
// {tenantId, durationMs, failed} so query text cannot cross it by construction.
export interface QueryActivitySample {
  tenantId: string;
  durationMs: number;
  failed: boolean;
}

export interface QueryActivityRecorder {
  record(sample: QueryActivitySample): void;
}

export interface QueryActivitySnapshot {
  /** The previous full minute (not the partial current one). */
  lastMinute: number;
  /** The current minute plus the 59 before it. */
  lastHour: number;
  errorsLastHour: number;
  /** null when lastHour === 0. */
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface QueryActivityReader {
  snapshot(tenantId: string, now: Date): QueryActivitySnapshot;
}
