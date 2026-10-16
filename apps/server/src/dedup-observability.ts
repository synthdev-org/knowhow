// Ingest-dedup OTel instruments (docs/plans/plan-workstream-7.md Phase 4, D12/D14) and the
// DedupOutcome -> label mapping, kept out of main.ts so it is unit-testable.
import type { DedupOutcome, IngestDedupStore } from "@knowhow/indexing";

interface MeterLike {
  createCounter(name: string, options: { unit?: string; description: string }): { add(value: number, attributes: Record<string, string>): void };
  createHistogram(
    name: string,
    options: { unit?: string; description: string; advice?: { explicitBucketBoundaries?: number[] } },
  ): { record(value: number): void };
}

export const DEDUP_LOOKUP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5, 7.5, 10];

export function createDedupOutcomeRecorder(meter: MeterLike): (o: DedupOutcome) => void {
  const total = meter.createCounter("indexing_dedup_total", {
    description:
      "Ingest dedup decisions, exactly one per delivery reaching the dedup block (decision|stamp|source; error_class on error_open) — docs/plans/plan-workstream-7.md Phase 4",
  });
  const bytes = meter.createCounter("indexing_dedup_content_bytes_total", {
    unit: "By",
    description: "UTF-8 content bytes per dedup decision and source, the avoided-work proxy (D12) — docs/plans/plan-workstream-7.md",
  });
  const lookup = meter.createHistogram("indexing_dedup_lookup_seconds", {
    unit: "s",
    description: "getDedupState wall time including pool wait (D14) — docs/plans/plan-workstream-7.md",
    advice: { explicitBucketBoundaries: DEDUP_LOOKUP_BUCKETS },
  });
  return (o) => {
    total.add(1, { decision: o.decision, stamp: o.stamp, source: o.source, ...(o.errorClass ? { error_class: o.errorClass } : {}) });
    bytes.add(o.contentBytes, { decision: o.decision, source: o.source });
    if (o.lookupSeconds !== undefined) lookup.record(o.lookupSeconds);
  };
}

// Composition helper for main.ts: absent (no lookup, no fingerprint, no counters) unless shadow mode is on.
export function buildDedupDeps(
  cfg: { skipUnchangedShadow?: boolean; dedupSalt?: string },
  d: { store: IngestDedupStore; chunkerId: string; buildId: string; meter: MeterLike },
):
  | { dedup: { store: IngestDedupStore; chunkerId: string; buildId: string; salt: string }; onDedupOutcome: (o: DedupOutcome) => void }
  | undefined {
  if (!cfg.skipUnchangedShadow) return undefined;
  return {
    dedup: { store: d.store, chunkerId: d.chunkerId, buildId: d.buildId, salt: cfg.dedupSalt ?? "" },
    onDedupOutcome: createDedupOutcomeRecorder(d.meter),
  };
}
