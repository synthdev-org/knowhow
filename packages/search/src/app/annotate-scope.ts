// Scope annotator (plan-rag-gaps-2026-12.md Phase 1, S1: an independent function called in order from
// `Search.executeUnobserved`, with its own flag; not a shared facade). Pure: annotates the returned page only and never
// reorders, filters or drops (INV-S2). Present only when the caller sent scopes (INV-S1), so other output is untouched.
import { scopeMatch } from "../domain/scope-match.js";
import type { ScoredResult } from "../domain/ranking-policy.js";

export type ScopeAnnotationOutcome = "all_in_scope" | "mixed" | "none_in_scope";

export interface ScopeAnnotation {
  results: ScoredResult[];
  inScopeCount: number;
  /** Absent for an empty page (nothing to say about it). */
  outcome?: ScopeAnnotationOutcome;
}

/**
 * A hit with no fact context (summaries, communities) carries no tags, and strict mode excludes it, so it is `other` and never counts as in
 * scope. An empty tag list on a hit that has a fact context stays `global` (INV-S3).
 * Returns `undefined` when there are no caller scopes: the caller then leaves the page untouched. */
export function annotateScope(page: readonly ScoredResult[], callerScopes: readonly string[] | undefined): ScopeAnnotation | undefined {
  if (callerScopes === undefined || callerScopes.length === 0) return undefined;
  const results = page.map((item) => ({ ...item, scopeMatch: item.factContext == null ? ("other" as const) : scopeMatch(item.factContext.scopes, callerScopes) }));
  const inScopeCount = results.filter((item) => item.scopeMatch !== "other").length;
  const outcome: ScopeAnnotationOutcome | undefined =
    results.length === 0 ? undefined : inScopeCount === results.length ? "all_in_scope" : inScopeCount === 0 ? "none_in_scope" : "mixed";
  return { results, inScopeCount, ...(outcome !== undefined ? { outcome } : {}) };
}
