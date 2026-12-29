// QueryContext — search/domain's internal (camelCase) view of the request
// context every use case in the `Query` port accepts (spec-mcp-server.md
// "Shared shapes" / spec-search.md "Multi-tenancy and access control").
//
// This is the ALREADY-RESOLVED, server-injected context: `tenantId` and
// `accessLevel` arrive here only via identity/'s resolved Principal
// (docs/plans/plan-phase-4.md "The access-control boundary") — never
// caller-supplied. search/ never re-sources or defaults either field; it
// only ever propagates them verbatim into IndexQuery calls (a later,
// app-layer concern, out of this slice's scope).
//
// Wire-level JSON (spec-mcp-server.md) is snake_case
// (tenant_id/access_level/as_of/include_superseded/include_expired); mapping
// between that and this camelCase shape happens at mcp-server/'s boundary,
// never here (per this repo's established JSON-vs-internal-casing
// convention) — this type is the internal shape only.
//
// Reuses indexing/'s `Sensitivity` union for `accessLevel` rather than
// redeclaring the same four-value enum a second time (single source of
// truth for the enum values crossing the search/indexing boundary).
import type { EmbeddableSourceType, Sensitivity } from "@knowhow/indexing";

export type AccessLevel = Sensitivity;

/** Max entries / characters per entry of a strict scope set (the `projects` tag limits, projects/app/validation.ts). */
export const STRICT_SCOPE_MAX_ENTRIES = 20;
export const STRICT_SCOPE_MAX_LENGTH = 100;

export interface QueryContext {
  tenantId: string;
  scopes?: string[];
  /**
   * plan-rag-gaps-2026-12.md Phase 2: opt-in strict scoping for `Search` only. `'strict'` turns the caller's `scopes` from a
   * ranking signal into a pre-LIMIT hard filter (a relevance aid, not an authorization boundary). Absent = ranking-only.
   */
  scopeMode?: "strict";
  asOf: string; // ISO 8601; default "now", resolved by the caller before this type is built
  accessLevel: AccessLevel;
  environment?: string | null;
  region?: string | null;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11): caller-supplied (mcp-server's wire
  // boundary rejects non-conforming input before it ever reaches this type
  // — Assumption A3) or, once query-context inference (Decision D3) ships,
  // inferred. Ranking-only, same treatment as scopes/environment/region
  // above — never a hard filter, so it is likewise excluded from
  // `HardFilterContext` below. (`scopes`, not `components`, becomes a hard filter under `scopeMode: 'strict'`, Phase 2,
  // entering `HardFilterContext.strictScopes`.)
  components?: string[];
  includeSuperseded: boolean;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.2) — widened from a required `boolean` to a TRI-STATE:
  // `undefined` means the caller omitted `include_expired` entirely, `true`/
  // `false` mean the caller supplied it explicitly. This distinction is the
  // caller-omitted-only rule's load-bearing signal — mcp-server/'s
  // wire->internal mapping now threads it through rather than defaulting it
  // away (spec-mcp-server.md "Shared shapes": "rather than defaulting
  // include_expired away to a plain boolean before search/app ever sees
  // it"). Every consumer that needs a definite boolean resolves this
  // BEFORE `toHardFilterContext`/`computeFilterHash`/an `IndexQuery` call —
  // `search/app/search.ts`'s query-context-inference merge does this for
  // `Search`; `GetRef`/`GetRelated` (which never infer) default it
  // themselves (`?? false`), identical to today's resolved behavior.
  includeExpired?: boolean;
  /**
   * spec-shared-memory.md R5: the server-injected viewer (`Principal.subject`), never caller-supplied. `null`/absent = no
   * resolvable viewer, so only org-visible rows are readable. Appended last; threaded to indexing in a later step.
   */
  viewer?: string | null;
  /**
   * plan-memory-groups.md D1: the viewer's live group ids, server-injected from `Principal.groupIds` (never caller-supplied, never
   * from a cursor). Absent = `[]` = no groups. Ignored when `viewer` is null. Bound to indexing as the `uuid[]` group set.
   */
  viewerGroups?: readonly string[];
}

// The exact, and ONLY, hard-filter-relevant subset of QueryContext that may
// ever influence a minted cursor's filterHash (docs/plans/plan-phase-4.md
// "D. Cursor pagination"; spec-search.md "Pagination"). `scopes`,
// `environment`, `region`, and `components` (Decision D2) are DELIBERATELY
// excluded — they are ranking signals, not hard filters (the scoring-split
// boundary), so they must never invalidate a cursor. Keeping this as its own
// narrow type (rather than hashing `QueryContext` directly) makes "only
// these fields feed the hash" a structural property of the code, not a
// convention someone could silently break by widening QueryContext later.
// `sourceTypes` (plan-workstream-4 A12) is the one non-request-derived
// member: the deployment's effective candidate-type set, present only when it
// differs from the default set, so default-set cursors hash byte-identically.
export interface HardFilterContext {
  tenantId: string;
  accessLevel: AccessLevel;
  asOf: string;
  includeSuperseded: boolean;
  includeExpired: boolean;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.1) — the internal-only, past-only temporal widening an
  // inferred `historical` query-context marker resolves to. NEVER settable
  // from the wire (`query_context` has no such field — spec-fact-context.md
  // "Retrieval requirements": "never on the wire-level query_context — it
  // is not caller-settable"). Always a definite boolean here (never
  // tri-state, unlike `QueryContext.includeExpired` above) — by the time a
  // `HardFilterContext` exists, every tri-state has already been resolved
  // (A8.2's postcondition).
  includePastExpired: boolean;
  // docs/plans/plan-workstream-4.md A12 — the effective candidate source-type
  // set, set by `Search` ONLY when it differs from the default set (as a
  // set). Absent means "the default set", so default cursors hash
  // byte-identically to before this field existed. Server-recomputed, never
  // carried in the cursor payload.
  sourceTypes?: EmbeddableSourceType[];
  // plan-rag-gaps-2026-12.md Phase 2 (INV-S6): the strict-mode scope set, present ONLY for a strict `Search` request
  // (set by `Search`, never by `toHardFilterContext`, so `GetRef`/`GetRelated` hashes are untouched). Binds a cursor to
  // the scope filter that minted it. Size-bounded (STRICT_SCOPE_MAX_*), enforced in `computeFilterHash`.
  strictScopes?: string[];
  // spec-shared-memory.md R5/R8: binds a cursor to the viewer that minted it. Serialised only when non-null.
  viewer?: string | null;
  // plan-memory-groups.md D1: appended after viewer, only when non-empty (and a viewer exists), so groupless hashes are byte-identical.
  viewerGroups?: readonly string[];
}

export function toHardFilterContext(context: QueryContext): HardFilterContext {
  return {
    tenantId: context.tenantId,
    accessLevel: context.accessLevel,
    asOf: context.asOf,
    includeSuperseded: context.includeSuperseded,
    // `?? false` here mirrors GetRef/GetRelated's own default-when-omitted
    // resolution below — inference (Search-only) never changes this value,
    // only `includePastExpired` (search/app/search.ts overrides that one
    // field on top of this function's result once the merge/cursor-decode
    // step resolves it).
    includeExpired: context.includeExpired ?? false,
    includePastExpired: false,
    ...(context.viewer != null ? { viewer: context.viewer } : {}),
    ...(context.viewer != null && context.viewerGroups !== undefined && context.viewerGroups.length > 0 ? { viewerGroups: context.viewerGroups } : {}),
  };
}
