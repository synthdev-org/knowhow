// #lizard forgives global
// RankingPolicy — "the heart of the module" (spec-search.md "Position and
// directory shape"). Pure domain logic, no I/O, no port calls
// (docs/plans/plan-phase-4.md "C. RankingPolicy"; the scoring-split boundary:
// hard filters + base relevance live inside indexing's IndexQuery; EVERY
// ranking signal lives here).
//
// final_score = base_score × W_scope × W_trust × W_epistemic × W_staleness ×
//               W_env_region × W_components
//
// Multiplicative so demote-never-exclude is structural: every multiplier is
// > 0, with exactly ONE deliberate exception — the question rule below.
// Orderings within each signal are normative (spec-fact-context.md
// "Retrieval requirements"); the numeric weights are draft config defaults,
// tunable via SEARCH_* config at a later (composition-root) stage — shipped
// here as the v1 defaults from spec-search.md's "Ranking model" table.
import type { CandidateHit, EpistemicStatus, FactContext } from "@knowhow/indexing";

import type { ScopeMatch } from "./scope-match.js";

export interface Ref {
  type: string;
  id: string;
}

export interface ScoredResult {
  ref: Ref;
  content: string;
  score: number; // final_score
  factContext: FactContext | null;
  summary: string | null;
  matchedExcerpt: string | null;
  // spec-search.md decision 6 / spec-reconciliation.md decision 6: carried
  // straight through from CandidateHit, unchanged — an annotation, NEVER a
  // ranking signal. `RankingPolicy.score` never reads this field; `rank`
  // below threads it explicitly (candidate.conflictFlag), same convention as
  // summary/matchedExcerpt just above (spec-search.md: "RankingPolicy.rank
  // builds ScoredResult field-by-field (never spreads the candidate), so
  // conflictFlag is threaded explicitly, not implicitly").
  conflictFlag: CandidateHit["conflictFlag"];
  // Populated by pipeline stage 5 (Relate), a later app-layer concern —
  // never set by RankingPolicy itself. Declared here because ScoredResult is
  // the module's one output value object (spec-search.md "Position and
  // directory shape": "ScoredResult... value objects") and its full shape,
  // including this optional field, is fixed by spec-search.md's Query port
  // contract (`ScoredResult: { ..., relatedEntities? }`).
  relatedEntities?: Array<{ entity: { id: string; name: string; type: string }; rel: string }>;
  // Plain data (plan-container-indexing-policy.md Phase 5), carried straight
  // from CandidateHit.llmEnrichment — never a ranking signal. `false` = the
  // content must not be sent to an LLM at query time. ABSENT = unknown and
  // MUST be treated as `false` (fail closed) by every synthesis consumer.
  llmEnrichment?: boolean;
  // docs/plans/plan-agent-notes.md Phase 4 (R20d): set ONLY on hits whose document source is in the injected
  // unverified-source set (search/app's source-marking.ts, never RankingPolicy). Absent otherwise, so other
  // sources' results are unchanged. `origin` is a short machine label (e.g. "agent_note").
  unverified?: true;
  origin?: string;
  // plan-rag-gaps-2026-12.md Phase 1: read-time annotation (search/app's annotate-scope.ts, never RankingPolicy), set only when the
  // caller sent scopes and SEARCH_SCOPE_FEATURES_ENABLED is on. Absent otherwise, so output without scopes is unchanged.
  scopeMatch?: ScopeMatch;
  // plan-rag-gaps-2026-12.md Phase 5: read-time injection annotation (search/app's annotate-injection.ts, never RankingPolicy; INV-I1). Present only when the
  // detector fired and SEARCH_INJECTION_ANNOTATION_ENABLED is on (INV-I5). Advisory: its absence proves nothing.
  injectionSuspected?: true;
}

// Context RankingPolicy needs beyond each candidate's own factContext — the
// caller's scopes/environment/region (ranking signals, spec-fact-context.md
// axis 1/7/8) and asOf (for staleness decay), plus the plan's
// question-seeking classification (QueryPlanner, this module).
export interface RankingContext {
  asOf: string; // ISO 8601 — same value passed to IndexQuery.searchCandidates
  callerScopes?: string[];
  callerEnvironment?: string | null;
  callerRegion?: string | null;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11): caller-supplied (or, once query-context
  // inference — Decision D3 — ships, inferred) components — ranking-only,
  // same "context RankingPolicy needs beyond each candidate's own
  // factContext" role as callerEnvironment/callerRegion above.
  callerComponents?: string[];
  isQuestionSeekingQuery: boolean; // QueryPlan.isQuestionShapedSeekingQuestions
}

export interface RankingWeights {
  scope: {
    exactProject: number;
    group: number;
    global: number;
    differentProject: number;
    // Agent notes (spec-agent-notes.md D3): a note fact carries a single `note:<slug>` scope. Optional with
    // defaults (DEFAULT_NOTE_WEIGHTS) so fixtures built before this existed still compile.
    noteSameRepo?: number;
    noteOther?: number;
  };
  // Distinct ordering for when the caller passed no scopes at all
  // (spec-fact-context.md "No-scope default").
  scopeNoFilter: {
    global: number;
    group: number;
    project: number;
  };
  trust: {
    tier1: number;
    tier2: number;
    tier3: number;
  };
  epistemic: {
    statedDecided: number;
    proposed: number;
    opinion: number;
    // The single permitted zero's non-zero alternative — applied only when
    // isQuestionSeekingQuery is true (see epistemicWeight below). The
    // zero itself is NOT configurable; it is structural (the "single
    // permitted zero" rule), never a weight lookup.
    questionSeeking: number;
  };
  staleness: {
    // Half-life in days per trust tier, index 0 = tier 1 (least steep decay)
    // … index 2 = tier 3 (steepest decay) — "steeper decay for lower trust
    // tiers" (spec-fact-context.md axis 10; spec-search.md "Ranking model").
    halfLifeDaysByTier: [number, number, number];
  };
  envRegion: {
    match: number;
    mismatch: number;
  };
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11; Assumption A5): `overlap` also covers the
  // "either side empty" neutral case (reused, same convention envRegion's
  // own `match` already follows for its NULL-either-side case above) —
  // `disjoint` applies only when both sides are non-empty and share no
  // value.
  components: {
    overlap: number;
    disjoint: number;
  };
}

// Plan S7 tuning call: both below `global` (0.85) and exact-project (1.0); same-repo above other-repo; other-repo
// above `differentProject` (a note is team-contributed and unverified, not a different project's document). With the
// tier-3 multiplier a same-repo note scores 0.7 x 0.75 = 0.525, under global x tier 3 (0.6375). 0.7 also sits strictly under scopeNoFilter.project (0.8): at 0.8 a same-repo note tied a same-tier project document when the caller passed only note: scopes.
export const DEFAULT_NOTE_WEIGHTS = { noteSameRepo: 0.7, noteOther: 0.4 } as const;

// Draft v1 defaults (spec-search.md "Ranking model" table). Orderings are
// normative; these numbers are tunable via SEARCH_* config at the
// composition root (a later stage) without touching this module's logic.
export const DEFAULT_RANKING_WEIGHTS: RankingWeights = {
  scope: { exactProject: 1.0, group: 0.95, global: 0.85, differentProject: 0.25, ...DEFAULT_NOTE_WEIGHTS },
  scopeNoFilter: { global: 1.0, group: 0.95, project: 0.8 },
  trust: { tier1: 1.0, tier2: 0.9, tier3: 0.75 },
  epistemic: { statedDecided: 1.0, proposed: 0.8, opinion: 0.7, questionSeeking: 0.8 },
  staleness: { halfLifeDaysByTier: [720, 360, 180] },
  envRegion: { match: 1.0, mismatch: 0.6 },
  components: { overlap: 1.0, disjoint: 0.7 },
};

// #lizard forgives
function scopeWeight(factScopes: string[], rawCallerScopes: string[] | undefined, weights: RankingWeights): number {
  const isNote = (scope: string): boolean => scope.startsWith("note:");
  const noteTags = factScopes.filter(isNote);
  if (noteTags.length > 0) {
    // A note fact never falls through to scopeNoFilter.project / differentProject: same repo only when the caller
    // holds the same non-reserved `note:` scope; `note:_` (no repo), other repos and no caller scopes are `noteOther`.
    const sameRepo = noteTags.some((tag) => tag !== "note:_" && rawCallerScopes?.includes(tag) === true);
    return sameRepo
      ? (weights.scope.noteSameRepo ?? DEFAULT_NOTE_WEIGHTS.noteSameRepo)
      : (weights.scope.noteOther ?? DEFAULT_NOTE_WEIGHTS.noteOther);
  }
  // Caller `note:` scopes are split off first so `--repo` never demotes a non-note document; if nothing else
  // remains, non-note documents take the no-caller-scope branch.
  const callerScopes = rawCallerScopes?.filter((scope) => !isNote(scope));
  const hasGlobal = factScopes.includes("global");
  const projectTags = factScopes.filter((scope) => scope.startsWith("project:"));
  const groupTags = factScopes.filter((scope) => scope.startsWith("group:"));

  if (!callerScopes || callerScopes.length === 0) {
    // No-scopes-passed ordering (spec-fact-context.md "No-scope default"):
    // global and group-scoped rank above narrowly project-scoped.
    if (hasGlobal) {
      return weights.scopeNoFilter.global;
    }
    if (groupTags.length > 0) {
      return weights.scopeNoFilter.group;
    }
    return weights.scopeNoFilter.project;
  }

  // Caller passed scopes: exact project match > group match > global >
  // scoped to a different project (strong demotion, never exclusion).
  // Only the "exact project" tier and the "different project" (worst) tier
  // are conditioned on overlap with the caller's own scopes — a project tag
  // is inherently narrow/specific, so it only earns the top tier when it
  // actually matches what the caller cares about, and only earns the bottom
  // tier when it doesn't. A `group:` tag is inherently broader than a single
  // project (spec-search.md's ordering), so ANY group tag qualifies for the
  // group tier here, regardless of which specific group it names — same
  // treatment `hasGlobal` already gets below.
  if (projectTags.some((tag) => callerScopes.includes(tag))) {
    return weights.scope.exactProject;
  }
  if (groupTags.length > 0) {
    return weights.scope.group;
  }
  if (hasGlobal) {
    return weights.scope.global;
  }
  return weights.scope.differentProject;
}

function trustWeight(tier: 1 | 2 | 3, weights: RankingWeights): number {
  switch (tier) {
    case 1:
      return weights.trust.tier1;
    case 2:
      return weights.trust.tier2;
    case 3:
      return weights.trust.tier3;
  }
}

// The single permitted zero multiplier anywhere in the model (spec-search.md
// "The question rule"). Every other branch of every other signal only ever
// demotes.
function epistemicWeight(
  status: EpistemicStatus,
  isQuestionSeekingQuery: boolean,
  weights: RankingWeights,
): number {
  switch (status) {
    case "stated":
    case "decided":
      return weights.epistemic.statedDecided;
    case "proposed":
      return weights.epistemic.proposed;
    case "opinion":
      return weights.epistemic.opinion;
    case "question":
      return isQuestionSeekingQuery ? weights.epistemic.questionSeeking : 0;
    default:
      // Defensive: EpistemicStatus is a closed 5-value union
      // (spec-fact-context.md axis 3); an unrecognized value here would be a
      // contract violation upstream, never a silent 1.0/0.
      throw new Error(`unhandled epistemic_status: ${String(status)}`);
  }
}

// "No decay" holds whenever the fact carries ANY explicit effective-window
// bound — effectiveFrom and/or effectiveUntil non-null, including half-open
// windows with only one bound set — because the window itself (not an
// age-based proxy) already establishes the fact's applicability, whether
// asOf falls inside it or outside it (out-of-window rows are reachable only
// via include_expired, an explicit history question, where age-demotion
// would fight the caller's stated intent). Decay applies in the one
// remaining case: BOTH bounds null — an undated fact is NOT "fresh forever"
// (spec-fact-context.md axis 2/10; spec-search.md "Ranking model" W_staleness
// row: "decay ... only when the fact has no explicit effective window").
// Corrected 2026-08-09 (docs/plans/plan-context-intelligence.md WP2): the
// previously shipped gate here was inverted relative to both specs — it
// decayed windowed facts and treated undated facts as fresh forever. See the
// erratum notes in spec-search.md "Ranking model" and spec-fact-context.md
// axis 10 for the full history; this is the code-side fix, not a semantic
// change to either spec.
function noDecayApplies(factContext: FactContext): boolean {
  return factContext.effectiveFrom !== null || factContext.effectiveUntil !== null;
}

function stalenessWeight(factContext: FactContext, asOf: string, weights: RankingWeights): number {
  if (noDecayApplies(factContext)) {
    return 1.0;
  }
  const asOfMs = Date.parse(asOf);
  const assertedMs = Date.parse(factContext.assertedAt);
  const ageDays = Math.max(0, (asOfMs - assertedMs) / 86_400_000);
  const halfLifeDays = weights.staleness.halfLifeDaysByTier[factContext.trustTier - 1];
  const lambda = Math.LN2 / halfLifeDays;
  return Math.exp(-lambda * ageDays);
}

function envRegionWeight(
  factEnvironment: string | null,
  factRegion: string | null,
  callerEnvironment: string | null | undefined,
  callerRegion: string | null | undefined,
  weights: RankingWeights,
): number {
  const environmentMatches =
    callerEnvironment == null || factEnvironment == null || callerEnvironment === factEnvironment;
  const regionMatches = callerRegion == null || factRegion == null || callerRegion === factRegion;
  return environmentMatches && regionMatches ? weights.envRegion.match : weights.envRegion.mismatch;
}

// `context.callerComponents` is the SAME array reference for every
// candidate within one `rank()` call (search.ts builds one `RankingContext`
// and reuses it) — keyed by that reference (not its contents) so the O(n)
// `Set` build happens at most once per `rank()` call, not once per
// candidate, while still degrading safely (a fresh Set) for any caller that
// passes a different array each time (e.g. `score()` called directly in
// unit tests). A `WeakMap` (not a plain cache) so an array that's no longer
// referenced elsewhere — i.e. once its owning search request completes — is
// free to be garbage-collected instead of pinned here forever.
const callerComponentsSetCache = new WeakMap<string[], Set<string>>();

function callerComponentsSet(callerComponents: string[]): Set<string> {
  let set = callerComponentsSetCache.get(callerComponents);
  if (set === undefined) {
    set = new Set(callerComponents);
    callerComponentsSetCache.set(callerComponents, set);
  }
  return set;
}

// Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
// spec-fact-context.md axis 11; spec-search.md "Ranking model" W_components
// row; Assumption A5) — the sixth multiplier, mirroring `envRegionWeight`'s
// own match-or-empty-vs-mismatch shape: overlap (or either side empty) ->
// `weights.components.overlap`; both sides non-empty and disjoint ->
// `weights.components.disjoint`. Demote-never-exclude, same as every other
// signal in this file — `disjoint` is a draft-tunable 0.7, never 0.
function componentsWeight(
  factComponents: string[],
  callerComponents: string[] | undefined,
  weights: RankingWeights,
): number {
  if (!callerComponents || callerComponents.length === 0 || factComponents.length === 0) {
    return weights.components.overlap;
  }
  const callerSet = callerComponentsSet(callerComponents);
  const overlaps = factComponents.some((component) => callerSet.has(component));
  return overlaps ? weights.components.overlap : weights.components.disjoint;
}

// Exported so callers needing this exact total order (e.g. search.ts's
// isAfterMarker) share one definition instead of risking a second
// hand-written comparison drifting from compareScoredResults's ordering.
export function refKey(ref: Ref): string {
  return `${ref.type}:${ref.id}`;
}

// Extracted from RankingPolicy.rank's inline `.sort` (docs/plans/
// plan-cross-encoder-reranking.md Phase 3) so `rerank-blend.ts` has one
// shared, single source of truth for "final_score desc, ref asc" instead of
// a second hand-written copy that could silently drift from this one. A
// pure refactor: RankingPolicy.rank's output is byte-identical before/after
// (regression-tested in ranking-policy.test.ts).
export function compareScoredResults(a: Pick<ScoredResult, "score" | "ref">, b: Pick<ScoredResult, "score" | "ref">): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  return refKey(a.ref).localeCompare(refKey(b.ref));
}

export class RankingPolicy {
  constructor(private readonly weights: RankingWeights = DEFAULT_RANKING_WEIGHTS) {}

  // Scores a single candidate. Exposed separately from `rank` so property-
  // style unit tests can exercise the demote-never-exclude guarantee and the
  // question-rule zero directly, without needing a full candidate list.
  score(candidate: CandidateHit, context: RankingContext): number {
    const { factContext, baseScore } = candidate;

    // Candidates without a fact-context row (summaries/communities, post-v1
    // in this phase): all multipliers neutral — spec-search.md "Ranking
    // model". Their sensitivity was already hard-filtered inside indexing
    // via the max-member-sensitivity rule; nothing for ranking to add.
    if (factContext === null) {
      return baseScore;
    }

    const wScope = scopeWeight(factContext.scopes, context.callerScopes, this.weights);
    const wTrust = trustWeight(factContext.trustTier, this.weights);
    const wEpistemic = epistemicWeight(factContext.epistemicStatus, context.isQuestionSeekingQuery, this.weights);
    const wStaleness = stalenessWeight(factContext, context.asOf, this.weights);
    const wEnvRegion = envRegionWeight(
      factContext.environment,
      factContext.region,
      context.callerEnvironment,
      context.callerRegion,
      this.weights,
    );
    const wComponents = componentsWeight(factContext.components, context.callerComponents, this.weights);

    return baseScore * wScope * wTrust * wEpistemic * wStaleness * wEnvRegion * wComponents;
  }

  // Pipeline stage 4 (Rank): scores every candidate and returns them in the
  // deterministic total order — final_score desc, ref asc as tiebreak
  // (spec-search.md "Ranking model" / "Non-functional requirements" —
  // determinism is a correctness property, tested as such here).
  rank(candidates: CandidateHit[], context: RankingContext): ScoredResult[] {
    return candidates
      .map(
        (candidate): ScoredResult => ({
          ref: candidate.ref,
          content: candidate.content,
          score: this.score(candidate, context),
          factContext: candidate.factContext,
          summary: candidate.summary,
          matchedExcerpt: candidate.matchedExcerpt,
          conflictFlag: candidate.conflictFlag,
          ...(candidate.llmEnrichment !== undefined ? { llmEnrichment: candidate.llmEnrichment } : {}),
        }),
      )
      .sort(compareScoredResults);
  }
}
