// lexlegis law LE1 (stateful property test), plan-rag-gaps-2026-12.md Phase 4 (B5, insufficient-evidence signal).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 "Insufficient-evidence signal"; packages/search/src/domain/evidence.ts,
// app/annotate-evidence.ts, app/search.ts annotateEvidence.
// Invariants: INV-E1 (absent unless exposed), E2 (pure: equal inputs, equal output), E3 (unknown under hybrid/multi-query), E4
// (never reads final_score), E5 (first page only), E6 (never changes results).
//
// Model: real Search, RankingPolicy and classifier; fake IndexQuery (permissive: it does not filter windows, so the law can
// see the classifier do it) and Embedder. The corpus stays within the overfetch floor so the pool is the whole corpus and the
// oracle, written independently of evidence.ts as a rule table, needs no model of the overfetch size.
// Gap closure: the oracle now predicts BOTH level and `reasons` (closed set, order included); scores are drawn on a 0.001 grid so gaps strictly
// between 0 and 0.01 occur (NARROW_MARGIN); windows include future, boundary-at-asOf, recurring and null fact contexts; history comes from
// `includeExpired` or from the inferred past-only widening alone; scores include NaN/Infinity; retrieval includes hybrid+multi-query together;
// the observe-mode assessment (onEvidence) is compared to the same oracle; telemetry that throws is swallowed; E4 runs on every search, not only
// when this action happened to be in expose-with-floor.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { QueryPlanner } from "../packages/search/src/domain/query-planner.ts";
import { RankingPolicy } from "../packages/search/src/domain/ranking-policy.ts";
import { Search, type SearchDeps } from "../packages/search/src/app/search.ts";
import { CALLER_TAGS, CTX, fromMask, FLOOR, maskMax, QUERY } from "./support/scope-search-world.ts";

type Retrieval = "dense" | "hybrid" | "multi" | "both";
type Mode = "off" | "observe" | "expose";
type Level = "sufficient" | "weak" | "none" | "unknown";
type History = "none" | "includeExpired" | "inferredPast";
const STATUSES = ["stated", "question", "opinion"] as const;
const WINDOWS = ["none", "current", "expired", "future", "fromAtAsOf", "untilAtAsOf", "recurring", "nullctx"] as const;
/** Whether a window kind contains CTX.asOf (2026-07-24T00:00:00Z); a recurring fact counts as in-window; no fact context counts as in-window. */
const IN_WINDOW: Record<(typeof WINDOWS)[number], boolean> = { none: true, current: true, expired: false, future: false, fromAtAsOf: true, untilAtAsOf: true, recurring: true, nullctx: true };
const RANK: Record<Level, number> = { unknown: -1, none: 0, weak: 1, sufficient: 2 };
const REASONS = ["no_results", "hybrid_retrieval", "multi_query", "floor_unset", "invalid_score", "no_in_window_hits", "below_floor", "none_in_scope", "narrow_margin"];
/** Special scores that are not finite numbers; `units` undefined marks them. */
const SPECIAL = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

interface EDoc {
  id: string;
  /** thousandths, undefined for a non-finite score. */
  units?: number;
  base: number;
  status: (typeof STATUSES)[number];
  window: (typeof WINDOWS)[number];
  tag: string;
  tier: 1 | 2 | 3;
}

function fact(d: EDoc) {
  if (d.window === "nullctx") return null;
  const from = { none: null, current: "2026-01-01T00:00:00Z", expired: "2026-01-01T00:00:00Z", future: "2027-01-01T00:00:00Z", fromAtAsOf: "2026-07-24T00:00:00Z", untilAtAsOf: null, recurring: "2025-12-01T00:00:00Z" }[d.window];
  const until = { none: null, current: null, expired: "2026-02-01T00:00:00Z", future: null, fromAtAsOf: null, untilAtAsOf: "2026-07-24T00:00:00Z", recurring: "2026-01-15T00:00:00Z" }[d.window];
  return {
    scopes: [d.tag],
    assertedAt: "2025-01-01T00:00:00Z",
    effectiveFrom: from,
    effectiveUntil: until,
    recurrence: d.window === "recurring" ? ("annual" as const) : null,
    epistemicStatus: d.status,
    trustTier: d.tier,
    sensitivity: "internal" as const,
    environment: null,
    region: null,
    components: [],
  };
}

// Non-finite scores sort last so the fake port stays a total order (the real port orders by SQL distance and never returns NaN).
const order = (x: number) => (Number.isNaN(x) ? Number.NEGATIVE_INFINITY : x);

function build(corpus: () => EDoc[], retrieval: Retrieval, history: History, extra: Partial<SearchDeps>): Search {
  return new Search({
    embedder: { embed: async () => new Array(384).fill(0.1), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: async () => ({ answer: "hyde", rewrites: ["paraphrase"], ...(history === "inferredPast" ? { inferredContext: { historical: true as const } } : {}) }) },
    indexQuery: {
      searchCandidates: async (req: { limit: number }) =>
        [...corpus()]
          .sort((a, b) => order(b.base) - order(a.base) || (a.id < b.id ? -1 : 1))
          .slice(0, req.limit)
          .map((d) => ({ ref: { type: "chunk" as const, id: d.id }, content: `content ${d.id}`, baseScore: d.base, summary: null, matchedExcerpt: null, factContext: fact(d), conflictFlag: null })),
      relatedEntitiesFor: async () => ({}),
    } as never,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: false, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { model: "fake-reranker", scorePairs: async (_q: string, texts: string[]) => texts.map(() => 40) },
    overfetchFloor: FLOOR,
    overfetchFactor: 1,
    scopeFeaturesEnabled: true,
    ...(retrieval === "hybrid" || retrieval === "both" ? { hybridRetrieval: true } : {}),
    ...(retrieval === "multi" || retrieval === "both" ? { multiQueryRewrites: 1 } : {}),
    ...(history === "inferredPast" ? { inferQueryContext: true } : {}),
    ...extra,
  });
}

interface Expected {
  level: Level;
  reasons: string[];
  /** true when the rank-1/rank-2 gap sits exactly on the 0.01 boundary, where float subtraction makes the call ambiguous. */
  ambiguousMargin: boolean;
}

/** Independent oracle: a rule table over integer thousandths, first rule that holds wins. `inScopeCount` is the page figure the scope annotator reports. */
function oracle(corpus: EDoc[], retrieval: Retrieval, floor: number | undefined, inScopeCount: number | undefined, history: boolean): Expected {
  const scope = inScopeCount === 0 ? ["none_in_scope"] : [];
  if (corpus.length === 0) return { level: "none", reasons: ["no_results"], ambiguousMargin: false };
  // hybrid wins over multi-query when both are on
  if (retrieval === "hybrid" || retrieval === "both") return { level: "unknown", reasons: ["hybrid_retrieval", ...scope], ambiguousMargin: false };
  if (retrieval === "multi") return { level: "unknown", reasons: ["multi_query", ...scope], ambiguousMargin: false };
  const inWindow = corpus.filter((d) => history || IN_WINDOW[d.window]);
  if (inWindow.length === 0) return { level: "none", reasons: ["no_in_window_hits", ...scope], ambiguousMargin: false };
  const finite = inWindow.filter((d) => d.units !== undefined).map((d) => d.units!).sort((a, b) => b - a);
  if (finite.length === 0) return { level: "unknown", reasons: ["invalid_score", ...scope], ambiguousMargin: false };
  if (floor === undefined || !Number.isFinite(floor)) return { level: "unknown", reasons: ["floor_unset", ...scope], ambiguousMargin: false };
  const top = finite[0]!;
  if (top < Math.round(floor * 1000)) return { level: "none", reasons: ["below_floor", ...scope], ambiguousMargin: false };
  const gap = finite.length > 1 ? top - finite[1]! : undefined;
  return { level: inScopeCount === 0 ? "weak" : "sufficient", reasons: [...(gap !== undefined && gap < 10 ? ["narrow_margin"] : []), ...scope], ambiguousMargin: gap === 10 };
}

class EvidenceSignalLaw extends Law {
  corpus: EDoc[] = [];
  mode: Mode = "off";
  floor: number | undefined;
  retrieval: Retrieval = "dense";
  history: History = "none";
  callerMask = 0;
  observed: Array<{ level: Level; reasons: string[] }> = [];
  violations: string[] = [];

  given() {
    this.corpus = [];
    this.mode = "off";
    this.floor = undefined;
    this.retrieval = "dense";
    this.callerMask = 0;
    this.history = "none";
    this.observed = [];
    this.violations = [];
  }

  deps(mode: Mode = this.mode, throwing = false): Partial<SearchDeps> {
    return {
      evidenceMode: mode,
      ...(this.floor !== undefined ? { evidenceFloor: this.floor } : {}),
      onEvidence: (a) => {
        this.observed.push({ level: a.level, reasons: [...a.reasons] });
        if (throwing) throw new Error("telemetry down");
      },
    };
  }

  actions() {
    return [
      // `units` on a 0.001 grid so gaps strictly inside (0, 0.01) occur; `special` draws NaN/Infinity/-Infinity.
      action("seedDoc", { units: Gen.int(-20, 1100), special: Gen.int(0, 12), window: Gen.int(0, WINDOWS.length - 1), status: Gen.int(0, 2), tag: Gen.int(0, 2), tier: Gen.int(1, 3), near: Gen.int(0, 9) }, (d) => {
        const prev = this.corpus.at(-1);
        // `near` > 5 places this score within 9 thousandths of the previous one (narrow margin territory)
        const units = d.special < 3 ? undefined : d.near > 5 && prev?.units !== undefined ? prev.units - 1 - (d.near - 6) * 2 : d.units;
        const base = units === undefined ? SPECIAL[d.special]! : units / 1000;
        this.corpus.push({ id: `d${String(this.corpus.length).padStart(2, "0")}`, ...(units !== undefined ? { units } : {}), base, status: STATUSES[d.status]!, window: WINDOWS[d.window]!, tag: ["project:a", "project:b", "global"][d.tag]!, tier: d.tier as 1 | 2 | 3 });
      }).when(() => this.corpus.length < 5),
      action("setMode", { m: Gen.int(0, 2) }, ({ m }) => {
        this.mode = (["off", "observe", "expose"] as const)[m]!;
      }),
      action("setFloor", { kind: Gen.int(0, 5), f: Gen.int(1, 999) }, ({ kind, f }) => {
        this.floor = kind === 0 ? undefined : kind === 1 ? Number.NaN : kind === 2 ? Number.POSITIVE_INFINITY : f / 1000;
      }),
      // A floor exactly equal to the best in-window score: the boundary is "not below".
      action("setFloorToTop", {}, () => {
        const top = Math.max(...this.corpus.filter((d) => d.units !== undefined && (this.history !== "none" || IN_WINDOW[d.window])).map((d) => d.units!));
        if (Number.isFinite(top)) this.floor = top / 1000;
      }).when(() => this.corpus.length > 0),
      action("setRetrieval", { r: Gen.int(0, 3) }, ({ r }) => {
        this.retrieval = (["dense", "hybrid", "multi", "both"] as const)[r]!;
      }),
      action("setHistory", { h: Gen.int(0, 2) }, ({ h }) => {
        this.history = (["none", "includeExpired", "inferredPast"] as const)[h]!;
      }),
      action("setCaller", { mask: Gen.int(0, maskMax(CALLER_TAGS)) }, ({ mask }) => {
        this.callerMask = mask;
      }),
      action("search", { limit: Gen.int(1, 3), throwing: Gen.bool() }, async ({ limit: drawn, throwing }) => {
        // A non-finite score cannot be minted into a keyset cursor (the real port never returns one), so such a corpus is read in one page.
        const limit = this.corpus.some((d) => d.units === undefined) ? 5 : drawn;
        const scopes = fromMask(CALLER_TAGS, this.callerMask);
        const ctx = { ...CTX, ...(scopes.length > 0 ? { scopes } : {}), ...(this.history === "includeExpired" ? { includeExpired: true } : {}) };
        const floorUsable = this.floor !== undefined && Number.isFinite(this.floor);
        const effective: Mode = this.mode === "expose" && !floorUsable ? "observe" : this.mode;
        const history = this.history !== "none";
        const subject = build(() => this.corpus, this.retrieval, this.history, this.deps(this.mode, throwing));
        const reference = build(() => this.corpus, this.retrieval, this.history, { evidenceMode: "off" });
        this.observed = [];
        let cursor: string | undefined;
        for (let page = 0; page < 6; page++) {
          const opts = { limit, ...(cursor !== undefined ? { cursor } : {}) };
          const got = await subject.execute(QUERY, ctx, opts);
          const ref = await reference.execute(QUERY, ctx, opts);
          const { evidence, ...rest } = got as typeof got & { evidence?: { level: Level; reasons: string[] } };
          // E6: results, order, cursor and has_more are the evidence-less pipeline's, and its cursors continue here (even with throwing telemetry).
          if (JSON.stringify(rest) !== JSON.stringify(ref)) this.violations.push(`page ${page}: output differs from the evidence-off pipeline`);
          if (page > 0) {
            // E5: only page 1 carries evidence, and later pages do no evidence work.
            if (evidence !== undefined) this.violations.push(`page ${page}: evidence on a continuation page`);
            if (this.observed.length !== 1 && this.observed.length !== 0) this.violations.push(`observer called ${this.observed.length} times by page ${page}`);
          }
          if (page === 0) {
            // E1: only in effective expose. The observer runs in observe and expose, once (a throwing observer does not drop the annotation).
            if ((evidence !== undefined) !== (effective === "expose")) this.violations.push(`evidence present=${String(evidence !== undefined)} with effective mode ${effective}`);
            const wantObserved = effective === "off" ? 0 : 1;
            if (this.observed.length !== wantObserved) this.violations.push(`observer called ${this.observed.length} times on page 1, want ${wantObserved}`);
            const want = oracle(this.corpus, this.retrieval, this.floor, got.inScopeCount, history);
            // The same assessment, observed in observe mode and exposed in expose mode, equals the oracle: level and (closed, ordered) reasons.
            for (const seen of effective === "expose" && evidence !== undefined ? [evidence] : this.observed) {
              const reasonsMatch = JSON.stringify(seen.reasons) === JSON.stringify(want.reasons) || (want.ambiguousMargin && JSON.stringify(seen.reasons.filter((r) => r !== "narrow_margin")) === JSON.stringify(want.reasons.filter((r) => r !== "narrow_margin")));
              if (seen.level !== want.level || !reasonsMatch) this.violations.push(`${effective}: ${seen.level} [${seen.reasons.join(",")}] want ${want.level} [${want.reasons.join(",")}] (retrieval ${this.retrieval}, history ${this.history}, floor ${String(this.floor)}, scopes ${scopes.length}, corpus ${this.corpus.map((d) => `${d.window}:${String(d.units ?? d.base)}`).join(" ")})`);
              if (seen.reasons.some((r) => !REASONS.includes(r))) this.violations.push(`reason outside the closed set: ${seen.reasons.join(",")}`);
            }
            if (evidence !== undefined && this.observed[0] !== undefined && (this.observed[0].level !== evidence.level || JSON.stringify(this.observed[0].reasons) !== JSON.stringify(evidence.reasons))) this.violations.push("exposed evidence differs from the observed assessment");
          }
          cursor = got.nextCursor;
          if (cursor === undefined) break;
        }

        // E4, E2 and monotonicity compare levels with no caller scopes (a scope reason depends on which hits land on the page); they run on
        // EVERY search against an expose+usable-floor instance, whatever the mode action drew, so they are never vacuous.
        if (scopes.length > 0) return;
        const floor = floorUsable ? this.floor : 0.3;
        const strict = (corpus: () => EDoc[], retrieval: Retrieval = this.retrieval) => build(corpus, retrieval, this.history, { evidenceMode: "expose", evidenceFloor: floor });
        const base = await strict(() => this.corpus).execute(QUERY, ctx, { limit });
        // E4: flip every status (question zeroes final_score) and tier (moves it); the level must not move.
        const flipped = this.corpus.map((d) => ({ ...d, status: d.status === "question" ? ("stated" as const) : ("question" as const), tier: (d.tier === 1 ? 3 : 1) as 1 | 3 }));
        const twin = await strict(() => flipped).execute(QUERY, ctx, { limit });
        if (JSON.stringify(base.evidence) !== JSON.stringify(twin.evidence)) this.violations.push(`evidence moved with fact contexts: ${JSON.stringify(base.evidence)} vs ${JSON.stringify(twin.evidence)}`);
        // E2: equal inputs give equal outputs.
        const again = await strict(() => this.corpus).execute(QUERY, ctx, { limit });
        if (JSON.stringify(again.evidence) !== JSON.stringify(base.evidence)) this.violations.push("equal inputs gave different evidence");
        // Monotone: adding a higher in-window dense hit never lowers the level. (Corpus is capped at 5, so the pool stays whole.)
        if (this.retrieval === "dense" && base.evidence !== undefined) {
          const higher = [...this.corpus, { id: "zz", units: 990, base: 0.99, status: "stated" as const, window: "current" as const, tag: "global", tier: 1 as const }];
          const raised = await strict(() => higher).execute(QUERY, ctx, { limit });
          if (raised.evidence !== undefined && RANK[raised.evidence.level] < RANK[base.evidence.level]) this.violations.push(`raising the top score lowered ${base.evidence.level} to ${raised.evidence.level}`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new EvidenceSignalLaw());
