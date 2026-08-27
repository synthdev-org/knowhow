// Wire-level (snake_case) rendering of the shared `FactContext` shape
// (spec-mcp-server.md "Shared shapes"). Every tool result carries this — "no
// tool returns bare content" (spec-mcp-server.md design principle 3).
//
// `FactContext` itself is owned by `indexing/domain`, not re-exported by
// name from search/'s barrel (mcp-server has no dependency edge to
// `indexing/` — tools/module-graph.json: `"mcp-server": ["search",
// "identity"]`). It IS structurally present as `ScoredResult["factContext"]`
// (search/'s exported `ScoredResult`, from its `RankingPolicy`), so this
// derives the type from that already-exported shape rather than
// deep-importing or re-declaring the indexing-owned type a second time.
import type { ScoredResult } from "@knowhow/search";

import { renderRef } from "./refs.js";

export type FactContext = NonNullable<ScoredResult["factContext"]>;

export interface WireFactContext {
  scopes: string[];
  asserted_at: string;
  effective_from: string | null;
  effective_until: string | null;
  // Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md): null
  // = non-recurring (plain window, unchanged). "annual" = effective_from/
  // effective_until above are the ANCHOR window, not the one period this
  // fact is ever valid — the calling agent needs this to interpret the
  // dates correctly, so it is surfaced verbatim rather than folded away.
  recurrence: FactContext["recurrence"];
  epistemic_status: FactContext["epistemicStatus"];
  trust_tier: FactContext["trustTier"];
  sensitivity: FactContext["sensitivity"];
  environment: string | null;
  region: string | null;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11): ranking-only, surfaced verbatim so the
  // calling agent can see, per result, which components it's tagged with —
  // the same "context fields on results are required in all cases" rule
  // every other axis already gets.
  components: string[];
}

// docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1) — the
// compact default shape for knowhow_search/knowhow_related results: the 4
// fields "an agent needs to decide whether to trust/use a result inline",
// versus the ~11-field `WireFactContext` above (R2.2's full shape, still
// returned unconditionally by knowhow_fetch's detail views). Field order
// mirrors R2.1's own listing (trust_tier, sensitivity, epistemic_status,
// scopes) rather than `WireFactContext`'s declaration order, since this
// type has no legacy call sites constraining it.
export interface WireCompactFactContext {
  trust_tier: FactContext["trustTier"];
  sensitivity: FactContext["sensitivity"];
  epistemic_status: FactContext["epistemicStatus"];
  scopes: string[];
}

export function renderFactContext(factContext: FactContext): WireFactContext;
export function renderFactContext(factContext: FactContext | null): WireFactContext | null;
// docs/plans/plan-axi-mcp-adaptation.md Phase 2 — `compact` is a new,
// optional second param (default `false`), extending the existing
// non-null/nullable overload pair above rather than replacing it: every
// pre-Phase-2 call site (a single argument, e.g. every knowhow_fetch
// detail-view call in fetch-tool.ts) still resolves to one of the two
// overloads above unchanged (arity 1 never matches these arity-2
// signatures), so those call sites' inferred types — and therefore their
// runtime output — stay byte-identical without being touched. Only a call
// site that explicitly passes a second argument (search-tool.ts/
// related-tool.ts's `useCompact`, a plain `boolean`) reaches this pair.
export function renderFactContext(
  factContext: FactContext | null,
  compact?: boolean,
): WireFactContext | WireCompactFactContext | null;
export function renderFactContext(
  factContext: FactContext | null,
  compact?: boolean,
): WireFactContext | WireCompactFactContext | null {
  if (factContext === null) {
    return null;
  }
  if (compact === true) {
    return {
      trust_tier: factContext.trustTier,
      sensitivity: factContext.sensitivity,
      epistemic_status: factContext.epistemicStatus,
      scopes: factContext.scopes,
    };
  }
  return {
    scopes: factContext.scopes,
    asserted_at: factContext.assertedAt,
    effective_from: factContext.effectiveFrom,
    effective_until: factContext.effectiveUntil,
    recurrence: factContext.recurrence,
    epistemic_status: factContext.epistemicStatus,
    trust_tier: factContext.trustTier,
    sensitivity: factContext.sensitivity,
    environment: factContext.environment,
    region: factContext.region,
    components: factContext.components,
  };
}

// spec-search.md decision 6 / spec-reconciliation.md decision 6: the
// unresolved-conflict annotation, wire-rendered. Same "derive from the
// already-exported ScoredResult shape, never deep-import indexing/'s own
// ConflictFlag type" convention as `FactContext` above (mcp-server has no
// dependency edge to `indexing/` — tools/module-graph.json).
export type ConflictFlag = NonNullable<ScoredResult["conflictFlag"]>;

export interface WireConflictFlag {
  // `ref` is the wire-prefixed string form (`chunk:<uuid>` / `prop:<uuid>`)
  // of `conflictFlag.conflictsWith`, rendered via `renderRef` — the SAME
  // prefixed-string convention every other cross-boundary ref uses
  // (refs.ts's own header comment: "rendering a {type, id} pair... into the
  // wire-level prefixed string a caller expects in a JSON response").
  conflicts_with: { ref: string };
  detected_at: string;
}

export function renderConflictFlag(conflictFlag: ConflictFlag): WireConflictFlag;
export function renderConflictFlag(conflictFlag: ConflictFlag | null): WireConflictFlag | null;
export function renderConflictFlag(conflictFlag: ConflictFlag | null): WireConflictFlag | null {
  if (conflictFlag === null) {
    return null;
  }
  return {
    conflicts_with: { ref: renderRef(conflictFlag.conflictsWith) },
    detected_at: conflictFlag.detectedAt,
  };
}
