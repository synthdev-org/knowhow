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

// plan-workstream-6.md D8: arms used per execute, plus dropped arms split by
// cause (embed = embedder/LM Studio, retrieval = DB/pool). Attributes are
// tenant + closed-enum reason — rewrite text never enters an OTel attribute.
export function recordQueryArms(
  instruments: { arms: DurationRecorder; dropped: CountRecorder },
  outcome: { queryArms?: number; droppedEmbedArms?: number; droppedRetrievalArms?: number; tenantId: string },
): void {
  if (outcome.queryArms === undefined) {
    return;
  }
  const attributes = { "knowhow.tenant_id": outcome.tenantId };
  instruments.arms.record(outcome.queryArms, attributes);
  for (const [reason, count] of [
    ["embed", outcome.droppedEmbedArms ?? 0],
    ["retrieval", outcome.droppedRetrievalArms ?? 0],
  ] as const) {
    if (count > 0) {
      instruments.dropped.add(count, { ...attributes, reason });
    }
  }
}

// Page-1 multi-query only: did the model deliver the rewrites asked for? A
// local model that ignores the ask shows up as `none`, with zero dropped arms.
export function recordRewriteYield(
  counter: CountRecorder,
  outcome: { rewriteYield?: string; tenantId: string },
): void {
  if (outcome.rewriteYield !== undefined) {
    counter.add(1, { result: outcome.rewriteYield, "knowhow.tenant_id": outcome.tenantId });
  }
}

// First pages only (the caller gates): the classifier's would-be route mix,
// independent of whether SEARCH_ADAPTIVE_ROUTING consumes it.
export function recordClassifiedRoute(counter: CountRecorder, outcome: { classifiedRoute?: string }): void {
  if (outcome.classifiedRoute !== undefined) {
    counter.add(1, { route: outcome.classifiedRoute });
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
export type QueryOutcomeMetricsInput = QueryDurationOutcome & {
  isFirstPage?: boolean;
  queryArms?: number;
  droppedEmbedArms?: number;
  droppedRetrievalArms?: number;
  rewriteYield?: string;
  classifiedRoute?: string;
};

export function createQueryOutcomeRecorder(meter: MeterLike): (outcome: QueryOutcomeMetricsInput) => void {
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
      "Multi-query arms requested but dropped on page 1, by reason (embed = embedder failure, retrieval = searchCandidates failure/pool pressure); a sustained non-zero rate means recall is reduced — docs/plans/plan-workstream-6.md D8",
  });
  const yieldCounter = meter.createCounter("search_rewrite_yield_total", {
    description:
      "Page-1 multi-query rewriter yield by result (full|partial|none): none/partial with no dropped arms means the model ignored the rewrites ask, so multi-query adds latency for no recall",
  });
  const classified = meter.createCounter("search_route_classified_total", {
    description:
      "First-page queries by the classifier's route (lookup|standard|complex), whether or not SEARCH_ADAPTIVE_ROUTING consumes it — read before flipping routing on to size the lookup share",
  });
  return (outcome) => {
    recordQueryDurations({ legacy, byRoute }, outcome);
    recordQueryArms({ arms, dropped }, outcome);
    recordRewriteYield(yieldCounter, outcome);
    if (outcome.isFirstPage === true) {
      recordClassifiedRoute(classified, outcome);
    }
  };
}
