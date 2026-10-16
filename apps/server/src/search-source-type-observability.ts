// Composition-root helpers for plan-workstream-4.md 3a, extracted from main.ts
// so the startup line and the counter are unit-testable (main() is not).

export function describeSearchSourceTypes(
  sourceTypes: readonly string[],
  raptorEnabled: boolean,
): { info: string; warn?: string } {
  const info = `server: search sourceTypes=${sourceTypes.join(",")}`;
  if (sourceTypes.includes("summary") && !raptorEnabled) {
    return {
      info,
      warn:
        "server: summaries enabled but RAPTOR job not enabled (INDEXING_RAPTOR_TENANT_IDS unset) — " +
        "no job will refresh summaries, so there is no staleness signal and existing summaries age indefinitely",
    };
  }
  return { info };
}

/** Increments by COUNT per source type; zero counts emit nothing. */
export function recordResultSourceTypes(
  counter: { add(value: number, attributes: Record<string, string>): void },
  outcome: { tenantId: string; resultCountBySourceType?: Record<string, number> },
): void {
  for (const [sourceType, count] of Object.entries(outcome.resultCountBySourceType ?? {})) {
    if (count > 0) counter.add(count, { source_type: sourceType, "knowhow.tenant_id": outcome.tenantId });
  }
}

/** First-page outcome counter; `route` is `"off"` when the outcome predates/omits routing. */
export function recordQueryOutcomeCount(
  counter: { add(value: number, attributes: Record<string, string>): void },
  outcome: { tenantId: string; route?: string },
  label: "ok" | "zero_results" | "low_score",
): void {
  counter.add(1, { outcome: label, "knowhow.tenant_id": outcome.tenantId, route: outcome.route ?? "off" });
}
