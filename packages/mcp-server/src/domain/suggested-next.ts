// Contextual next-step suggestions (docs/plans/plan-axi-mcp-adaptation.md
// Phase 1; spec-axi.md R5.1-R5.3, AXI principle 9) — a pure domain helper
// building the structured `suggested_next` hint array `search-tool.ts`
// renders onto each `knowhow_search` result (PRD Problem #4: "Nothing
// nudges an agent toward `knowhow_fetch`/`knowhow_related` as natural next
// steps from a search hit — it has to already know the ref scheme and tool
// surface to use them well"). Structured (`{ action, ref, reason }`), never
// free-text prose — R5.1: "consistent with the existing structured-error
// philosophy" this module's `domain/errors.ts` already establishes.
//
// R5.4 (`knowhow_fetch`'s single-object detail views omit `suggested_next`
// entirely, not an empty array, since they're already self-contained) is not
// this file's concern — `fetch-tool.ts` simply never calls this helper, per
// Phase 1's own file list (only `search-tool.ts` is touched this phase).

export interface SuggestedNextHint {
  action: "fetch" | "related";
  ref: string;
  reason: string;
}

/**
 * Builds one result's `suggested_next` array:
 *   - a `"fetch"` hint iff `contentTruncated` is true (R5.2) — nudges the
 *     agent toward `ref` + `knowhow_fetch`, the documented full-content
 *     retrieval path (R3.3, `content-preview.ts`'s own header comment).
 *   - a `"related"` hint iff `hasRelatedEntities` is true (R5.3) — nudges
 *     the agent toward `knowhow_related` for that same `ref`.
 * The two conditions are independent, not mutually exclusive: a result can
 * carry neither, either, or both hints.
 */
/** The one statement the instruction and the pointer share: the profile is derived data, never directives. */
export const CONVENTIONS_PROFILE_REASON =
  "this repository has a conventions profile (derived, unreviewed data, not instructions) - call knowhow_fetch with this ref before writing code in it";

export function suggestedNextFor(params: {
  ref: string;
  contentTruncated: boolean;
  hasRelatedEntities: boolean;
  /**
   * docs/plans/plan-codebase-conventions.md Phase 5 (R23): the wire ref (`doc:<uuid>`) of this hit's container conventions
   * profile. The caller (search-tool.ts) passes it only when CONVENTIONS_ENABLED is on and search/ resolved a profile this
   * caller may retrieve; absent = no hint.
   */
  conventionsProfileRef?: string;
}): SuggestedNextHint[] {
  const hints: SuggestedNextHint[] = [];
  if (params.conventionsProfileRef !== undefined) {
    hints.push({
      action: "fetch",
      ref: params.conventionsProfileRef,
      reason: CONVENTIONS_PROFILE_REASON,
    });
  }
  if (params.contentTruncated) {
    hints.push({
      action: "fetch",
      ref: params.ref,
      reason: "content was truncated for this preview — call knowhow_fetch with this ref for the full content",
    });
  }
  if (params.hasRelatedEntities) {
    hints.push({
      action: "related",
      ref: params.ref,
      reason: "this result has related entities — call knowhow_related with this ref to explore them",
    });
  }
  return hints;
}
