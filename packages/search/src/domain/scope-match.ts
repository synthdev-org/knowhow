// Scope annotation classifier (plan-rag-gaps-2026-12.md Phase 1; spec-search.md amendment 2026-12-25, INV-S3/S4).
// Pure. `scopeMatch` is a read-time ANNOTATION of how a hit relates to the caller's scopes: never stored, never a
// ranking input (`scopeWeight` in ranking-policy.ts is untouched; INV-S2).
export type ScopeMatch = "project" | "group" | "global" | "note" | "other";

export interface ClassifiedScopes {
  notes: string[];
  projects: string[];
  groups: string[];
  hasGlobal: boolean;
}

/** Splits a tag list by kind. Unknown tags (e.g. `env:prod`) fall into no bucket. */
export function classifyScopes(scopes: readonly string[]): ClassifiedScopes {
  return {
    notes: scopes.filter((tag) => tag.startsWith("note:")),
    projects: scopes.filter((tag) => tag.startsWith("project:")),
    groups: scopes.filter((tag) => tag.startsWith("group:")),
    hasGlobal: scopes.includes("global"),
  };
}

/**
 * Total, deterministic. Note handling first (as `scopeWeight` does: a note never falls through to project tiers; same
 * repo only when the caller holds that exact non-reserved `note:` tag), then project > group > global > other.
 * A `group:` tag counts only when the caller holds that exact tag (INV-S4). An untagged fact (empty scopes) applies
 * everywhere, so it is `global` (never `other`, matching strict mode's qualifying set).
 */
export function scopeMatch(hitScopes: readonly string[], callerScopes: readonly string[]): ScopeMatch {
  const hit = classifyScopes(hitScopes);
  if (hit.notes.length > 0) {
    return hit.notes.some((tag) => tag !== "note:_" && callerScopes.includes(tag)) ? "note" : "other";
  }
  if (hit.projects.some((tag) => callerScopes.includes(tag))) return "project";
  if (hit.groups.some((tag) => callerScopes.includes(tag))) return "group";
  if (hit.hasGlobal || hitScopes.length === 0) return "global";
  return "other";
}
