// Records Search.execute's wall time into the two duration histograms
// (docs/plans/plan-workstream-6.md D8): the legacy `search_query_duration_ms`
// series keeps its exact {hyde, knowhow.tenant_id} labels and values, and the
// new route-labeled series records the same value alongside it.
export interface DurationRecorder {
  record(value: number, attributes: Record<string, string>): void;
}

export interface QueryDurationOutcome {
  durationMs: number;
  hydeFallback: boolean;
  tenantId: string;
  route?: string;
}

export function recordQueryDurations(
  instruments: { legacy: DurationRecorder; byRoute: DurationRecorder },
  outcome: QueryDurationOutcome,
): void {
  instruments.legacy.record(outcome.durationMs, {
    hyde: outcome.hydeFallback ? "hyde_fallback" : "raw",
    "knowhow.tenant_id": outcome.tenantId,
  });
  instruments.byRoute.record(outcome.durationMs, { route: outcome.route ?? "off" });
}

export interface CountRecorder {
  add(value: number, attributes: Record<string, string>): void;
}

// plan-workstream-6.md D8: arms used per execute, plus requested-minus-used
// when a multi-query arm was dropped. Attributes are tenant-only — rewrite
// text never enters an OTel attribute.
export function recordQueryArms(
  instruments: { arms: DurationRecorder; dropped: CountRecorder },
  outcome: { queryArms?: number; requestedArms?: number; tenantId: string },
): void {
  if (outcome.queryArms === undefined) {
    return;
  }
  const attributes = { "knowhow.tenant_id": outcome.tenantId };
  instruments.arms.record(outcome.queryArms, attributes);
  const dropped = (outcome.requestedArms ?? outcome.queryArms) - outcome.queryArms;
  if (dropped > 0) {
    instruments.dropped.add(dropped, attributes);
  }
}

interface MeterLike {
  createHistogram(name: string, options: { unit?: string; description: string }): DurationRecorder;
  createCounter(name: string, options: { description: string }): CountRecorder;
}

// Registers the query-level duration + arm instruments (plan-workstream-6.md
// D8) and returns the single onQueryOutcome-facing recorder, so main.ts holds
// no inline metric wiring: search_route_query_duration_ms sits beside the
// untouched legacy search_query_duration_ms.
export function createQueryOutcomeRecorder(meter: MeterLike): (outcome: QueryDurationOutcome & { queryArms?: number; requestedArms?: number }) => void {
  const legacy = meter.createHistogram("search_query_duration_ms", {
    unit: "ms",
    description:
      "Search.execute whole-call wall time in ms, labeled by HyDE path (raw = query embedded directly, or via the mandatory raw-embed fallback; hyde_fallback = HyDE was attempted and failed/timed out/returned empty) and tenant — recorded for every execute, cursor continuations included",
  });
  // A NEW instrument: same wall time as the legacy series under a second name — never sum the two.
  const byRoute = meter.createHistogram("search_route_query_duration_ms", {
    unit: "ms",
    description:
      "Search.execute whole-call wall time in ms, labeled by route (lookup|standard|complex|off; off = SEARCH_ADAPTIVE_ROUTING unset) — overlaps search_query_duration_ms, never sum the two; docs/plans/plan-workstream-6.md D8",
  });
  const arms = meter.createHistogram("search_query_arms", {
    description:
      "Retrieval arms used per Search.execute (1 + multi-query extras actually used) — docs/plans/plan-workstream-6.md D8",
  });
  const dropped = meter.createCounter("search_query_arms_dropped_total", {
    description:
      "Multi-query arms requested but dropped on page 1 (embed or retrieval failure); a sustained non-zero rate means recall is reduced — docs/plans/plan-workstream-6.md D8",
  });
  return (outcome) => {
    recordQueryDurations({ legacy, byRoute }, outcome);
    recordQueryArms({ arms, dropped }, outcome);
  };
}
