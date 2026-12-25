/* eslint-disable @typescript-eslint/no-confusing-void-expression, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// plan-rag-gaps-2026-12.md (INV-X2, INV-O1): the read-time annotation counters and their hooks, extracted from main.ts so the
// instrument names, label keys and closed value sets are unit-testable (main() is not). search/ never creates metrics; it calls these hooks.
import { bucketResultSource, seedResultSourceLabels } from "./search-result-source-observability.js";

interface Counter {
  add(value: number, attributes?: Record<string, string>): void;
}
interface Histogram {
  record(value: number, attributes?: Record<string, string>): void;
}
export interface MeterLike {
  createCounter(name: string, options?: { description?: string }): Counter;
  createHistogram(name: string, options?: { description?: string; unit?: string; advice?: { explicitBucketBoundaries?: number[] } }): Histogram;
}

/** Closed label sets (INV-X2). The hook parameter types below are the same unions the search use cases declare. */
export const SCOPE_ANNOTATION_OUTCOMES = ["all_in_scope", "mixed", "none_in_scope"] as const;
export const ANNOTATION_NAMES = ["scope", "evidence", "injection"] as const;
export const STRICT_SCOPE_OUTCOMES = ["applied", "rejected_flag_off", "rejected_invalid"] as const;
export const INJECTION_SCAN_SURFACES = ["search", "fetch"] as const;
// The evidence classifier's closed reason codes (domain/evidence.ts EVIDENCE_REASONS) plus "none" for an empty reasons list; duplicated, not imported, as this file only depends on its own labels.
export const EVIDENCE_REASON_LABELS = ["no_results", "hybrid_retrieval", "multi_query", "floor_unset", "invalid_score", "no_in_window_hits", "below_floor", "none_in_scope", "narrow_margin", "none"] as const;
export const PROJECTS_RESOURCE_REASONS = ["insufficient_access_level", "projects_disabled", "store_error", "none"] as const;
export const EVIDENCE_LEVELS = ["sufficient", "weak", "none", "unknown"] as const;
export const PROJECTS_RESOURCE_OUTCOMES = ["ok", "denied", "unavailable"] as const;

export function createSearchAnnotationHooks(meter: MeterLike) {
  const scope = meter.createCounter("search_scope_annotation_total", {
    description:
      "Scope annotations of a returned page, by outcome (all_in_scope|mixed|none_in_scope). none_in_scope means the caller named a project scope and no returned hit belongs to it. Counters and logs only, no alert rule (spec-mcp-server.md, 2026-12-25 amendment)",
  });
  const degraded = meter.createCounter("search_annotation_degraded_total", {
    description:
      "Read-time search annotations that failed and were dropped, by annotation (scope|evidence|injection). The search still succeeded without that annotation; sustained non-zero means an annotator dependency is broken",
  });
  const injection = meter.createCounter("search_injection_suspected_total", {
    description:
      "Hits and fetches flagged injection_suspected by the read-time detector, by document source (closed set: confluence|github|slack|code|webhook|notion|agent-notes|conventions|other), counted only with SEARCH_INJECTION_ANNOTATION_ENABLED. A flag means instruction-like text was seen, not that an attack happened. No alert rule (spec-mcp-server.md, 2026-12-25 amendment)",
  });
  seedResultSourceLabels(injection);
  const strict = meter.createCounter("search_strict_scope_total", {
    description:
      "Strict scope_mode requests by outcome (applied|rejected_flag_off|rejected_invalid). rejected_flag_off means a client sent scope_mode strict while SEARCH_SCOPE_FEATURES_ENABLED is off; rejected_invalid means too many scopes or a malformed tag (a client bug that is otherwise in no error count). No alert rule (spec-mcp-server.md, 2026-12-25 amendment)",
  });
  const strictEmpty = meter.createCounter("search_strict_scope_empty_total", {
    description: "Strict scope_mode requests rejected because the effective scope set was empty (no explicit scopes and no credential default)",
  });
  const strictEmptyResult = meter.createCounter("search_strict_scope_empty_result_total", {
    description:
      "First-page strict scope_mode requests that retrieved nothing. Divide by search_strict_scope_total{outcome=applied}: a high ratio means agents pass tags that match no indexed content (typo, unindexed project), not that the corpus lacks an answer",
  });
  const evidence = meter.createCounter("search_evidence_total", {
    description:
      "First-page evidence assessments by level (sufficient|weak|none|unknown) and first reason code, counted in SEARCH_EVIDENCE_MODE observe and expose. unknown is expected under hybrid_retrieval or multi_query; floor_unset is a misconfiguration and invalid_score (NaN pre-policy scores) is a bug signal. No alert rule (spec-mcp-server.md, 2026-12-25 amendment)",
  });
  const evidenceTop = meter.createHistogram("search_evidence_top_score", {
    description:
      "Best in-window pre-policy dense cosine of a first page, recorded when the classifier saw a cosine (never under hybrid or multi-query). Read it in observe mode to choose SEARCH_EVIDENCE_FLOOR, and re-read it after an embedding model change: a cosine floor silently misclassifies if the score scale moves",
    advice: { explicitBucketBoundaries: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] },
  });
  const scanDuration = meter.createHistogram("search_injection_scan_duration_ms", {
    unit: "ms",
    description:
      "Wall time of one synchronous injection-detector pass (a whole result page on search, one document on fetch), by surface (search|fetch). The scan blocks the event loop, so a regression here slows every tenant yet only shows as a bump in search_query_duration_ms",
  });
  return {
    onScopeAnnotation: (outcome: (typeof SCOPE_ANNOTATION_OUTCOMES)[number]): void => scope.add(1, { outcome }),
    onAnnotationDegraded: (annotation: (typeof ANNOTATION_NAMES)[number]): void => degraded.add(1, { annotation }),
    onInjectionSuspected: (flag: { source: string }): void => injection.add(1, { source: bucketResultSource(flag.source) }),
    onStrictScope: (outcome: (typeof STRICT_SCOPE_OUTCOMES)[number]): void => strict.add(1, { outcome }),
    onStrictScopeEmpty: (): void => strictEmpty.add(1),
    onStrictScopeEmptyResult: (): void => strictEmptyResult.add(1),
    onInjectionScanDuration: (surface: (typeof INJECTION_SCAN_SURFACES)[number], durationMs: number): void => scanDuration.record(durationMs, { surface }),
    onEvidence: (assessment: { level: (typeof EVIDENCE_LEVELS)[number]; reasons?: readonly string[]; topScore?: number }): void => {
      const first = assessment.reasons?.[0];
      const reason = (EVIDENCE_REASON_LABELS as readonly string[]).includes(first ?? "none") ? (first ?? "none") : "none";
      evidence.add(1, { level: assessment.level, reason });
      if (assessment.topScore !== undefined && Number.isFinite(assessment.topScore)) evidenceTop.record(assessment.topScore);
    },
  };
}

export function createProjectsResourceReadHook(meter: MeterLike) {
  const counter = meter.createCounter("mcp_projects_resource_read_total", {
    description:
      "knowhow://projects reads by outcome (ok|denied|unavailable) and reason (none|insufficient_access_level|projects_disabled|store_error); an unavailable read is never an empty list. projects_disabled is configuration, store_error is an incident",
  });
  return (outcome: (typeof PROJECTS_RESOURCE_OUTCOMES)[number], reason?: string): void =>
    counter.add(1, { outcome, reason: (PROJECTS_RESOURCE_REASONS as readonly string[]).includes(reason ?? "none") ? (reason ?? "none") : "none" });
}

export function createCredentialDefaultScopesApplied(meter: MeterLike): Counter {
  return meter.createCounter("identity_credential_default_scopes_applied_total", {
    description: "requests where an api_key's default scopes were applied to Principal.scopes",
  });
}

export function createCredentialDefaultScopesIssued(meter: MeterLike): Counter {
  return meter.createCounter("identity_credential_default_scopes_total", { description: "api_key credentials issued with a default scope set" });
}
