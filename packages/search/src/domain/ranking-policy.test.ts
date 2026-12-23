// Unit tests for RankingPolicy (spec-search.md "Ranking model";
// docs/plans/plan-phase-4.md "C. RankingPolicy"). Property-style coverage of
// demote-never-exclude, the single question-status zero, the no-scope
// default ordering, staleness monotonicity/steepness, and the
// determinism/tiebreak total order.

import type { CandidateHit, ConflictFlag, EpistemicStatus, FactContext } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";
import { DEFAULT_RANKING_WEIGHTS, RankingPolicy, type RankingContext } from "./ranking-policy.js";

const BASE_FACT_CONTEXT: FactContext = {
  scopes: ["global"],
  assertedAt: "2026-01-01T00:00:00Z",
  effectiveFrom: null,
  effectiveUntil: null,
  recurrence: null,
  epistemicStatus: "stated",
  trustTier: 1,
  sensitivity: "internal",
  environment: null,
  region: null,
  components: [],
};

const BASE_CONTEXT: RankingContext = {
  asOf: "2026-01-01T00:00:00Z", // same instant as assertedAt -> zero age, isolates non-staleness signals
  callerScopes: undefined,
  callerEnvironment: undefined,
  callerRegion: undefined,
  callerComponents: undefined,
  isQuestionSeekingQuery: false,
};

function candidate(
  overrides: Omit<Partial<CandidateHit>, "factContext"> & { factContext?: Partial<FactContext> | null },
): CandidateHit {
  const { factContext, ...rest } = overrides;
  return {
    ref: { type: "chunk", id: "c1" },
    content: "some content",
    baseScore: 0.8,
    summary: null,
    matchedExcerpt: null,
    conflictFlag: null,
    ...rest,
    factContext: factContext === null ? null : { ...BASE_FACT_CONTEXT, ...factContext },
  };
}

describe("RankingPolicy", () => {
  const policy = new RankingPolicy();

  describe("candidates with no fact-context row", () => {
    it("applies all multipliers as neutral (score === baseScore)", () => {
      const hit = candidate({ baseScore: 0.42, factContext: null });
      expect(policy.score(hit, BASE_CONTEXT)).toBe(0.42);
    });
  });

  describe("demote-never-exclude (property: every non-question signal keeps score > 0)", () => {
    const trustTiers: Array<1 | 2 | 3> = [1, 2, 3];
    const epistemicStatuses: EpistemicStatus[] = ["stated", "decided", "proposed", "opinion"]; // excludes 'question'
    const scopeVariants: string[][] = [
      ["global"],
      ["group:platform"],
      ["project:go"],
      ["project:go", "project:justpark"],
      [],
    ];
    const callerScopeVariants: Array<string[] | undefined> = [undefined, [], ["project:go"], ["project:other"]];
    const envVariants: Array<string | null> = [null, "production", "staging"];
    // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4)
    // — extends this property to the sixth signal. `callerComponents` below
    // is fixed to a value that never appears in any variant here, so a
    // non-empty `componentVariants` entry is ALWAYS the worst case
    // (guaranteed disjoint, never accidental overlap) — the strongest test
    // of demote-never-exclude this signal can get.
    const componentVariants: string[][] = [[], ["billing"], ["auth", "billing"]];

    it("never produces a non-positive score for any combination of non-question signals", () => {
      let combinations = 0;
      for (const trustTier of trustTiers) {
        for (const epistemicStatus of epistemicStatuses) {
          for (const scopes of scopeVariants) {
            for (const callerScopes of callerScopeVariants) {
              for (const environment of envVariants) {
                for (const components of componentVariants) {
                  const hit = candidate({
                    baseScore: 1.0,
                    factContext: { trustTier, epistemicStatus, scopes, environment, region: "uk", components },
                  });
                  const context: RankingContext = {
                    asOf: "2027-01-01T00:00:00Z", // a full year of age, to also exercise staleness
                    callerScopes,
                    callerEnvironment: environment === "production" ? "staging" : "production", // force a mismatch sometimes
                    callerRegion: "us-ny", // force a region mismatch always
                    callerComponents: ["zzz-never-matches-any-variant"], // force a components mismatch whenever the fact has any
                    isQuestionSeekingQuery: false,
                  };
                  const score = policy.score(hit, context);
                  expect(score).toBeGreaterThan(0);
                  combinations++;
                }
              }
            }
          }
        }
      }
      expect(combinations).toBeGreaterThan(100); // sanity: the property was actually exercised broadly
    });
  });

  describe("the single permitted zero — the question rule", () => {
    it("zeroes epistemic_status='question' when the query is NOT question-seeking", () => {
      const hit = candidate({ baseScore: 1.0, factContext: { epistemicStatus: "question" } });
      const score = policy.score(hit, { ...BASE_CONTEXT, isQuestionSeekingQuery: false });
      expect(score).toBe(0);
    });

    it("ranks epistemic_status='question' at the draft 0.8 weight when the query IS question-seeking", () => {
      const hit = candidate({ baseScore: 1.0, factContext: { epistemicStatus: "question" } });
      const score = policy.score(hit, { ...BASE_CONTEXT, isQuestionSeekingQuery: true });
      expect(score).toBeCloseTo(1.0 * DEFAULT_RANKING_WEIGHTS.epistemic.questionSeeking, 10);
      expect(score).not.toBe(0);
    });

    it("is the ONLY zero: no other epistemic status ever zeroes, question-seeking or not", () => {
      const nonQuestionStatuses: EpistemicStatus[] = ["stated", "decided", "proposed", "opinion"];
      for (const epistemicStatus of nonQuestionStatuses) {
        for (const isQuestionSeekingQuery of [false, true]) {
          const hit = candidate({ baseScore: 1.0, factContext: { epistemicStatus } });
          const score = policy.score(hit, { ...BASE_CONTEXT, isQuestionSeekingQuery });
          expect(score).toBeGreaterThan(0);
        }
      }
    });
  });

  describe("W_scope — caller passed scopes", () => {
    const callerScopes = ["project:go"];

    it("ranks an exact project match above a group match", () => {
      const exact = policy.score(candidate({ factContext: { scopes: ["project:go"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      const group = policy.score(candidate({ factContext: { scopes: ["group:platform"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      expect(exact).toBeGreaterThan(group);
    });

    it("ranks a group match above global", () => {
      const group = policy.score(candidate({ factContext: { scopes: ["group:platform"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      const global = policy.score(candidate({ factContext: { scopes: ["global"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      expect(group).toBeGreaterThan(global);
    });

    it("ranks global above a different project's scope (strong demotion, never zero)", () => {
      const global = policy.score(candidate({ factContext: { scopes: ["global"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      const differentProject = policy.score(candidate({ factContext: { scopes: ["project:justpark"] } }), {
        ...BASE_CONTEXT,
        callerScopes,
      });
      expect(global).toBeGreaterThan(differentProject);
      expect(differentProject).toBeGreaterThan(0);
    });
  });

  describe("W_scope — no scopes passed (distinct ordering)", () => {
    it("ranks global and group-scoped facts above a narrowly project-scoped one", () => {
      const global = policy.score(candidate({ factContext: { scopes: ["global"] } }), {
        ...BASE_CONTEXT,
        callerScopes: undefined,
      });
      const group = policy.score(candidate({ factContext: { scopes: ["group:platform"] } }), {
        ...BASE_CONTEXT,
        callerScopes: undefined,
      });
      const project = policy.score(candidate({ factContext: { scopes: ["project:go"] } }), {
        ...BASE_CONTEXT,
        callerScopes: undefined,
      });
      expect(global).toBeGreaterThan(group);
      expect(group).toBeGreaterThan(project);
      expect(project).toBeGreaterThan(0);
    });

    it("treats an empty caller-scopes array the same as undefined (no filter)", () => {
      const withUndefined = policy.score(candidate({ factContext: { scopes: ["project:go"] } }), {
        ...BASE_CONTEXT,
        callerScopes: undefined,
      });
      const withEmpty = policy.score(candidate({ factContext: { scopes: ["project:go"] } }), {
        ...BASE_CONTEXT,
        callerScopes: [],
      });
      expect(withEmpty).toBe(withUndefined);
    });

    it("no-scope ordering is DISTINCT from the caller-scopes ordering (global ranks differently)", () => {
      const noScopeGlobalWeight = DEFAULT_RANKING_WEIGHTS.scopeNoFilter.global;
      const callerScopesGlobalWeight = DEFAULT_RANKING_WEIGHTS.scope.global;
      expect(noScopeGlobalWeight).not.toBe(callerScopesGlobalWeight);
    });
  });

  describe("W_trust", () => {
    it("ranks tier 1 above tier 2 above tier 3", () => {
      const tier1 = policy.score(candidate({ factContext: { trustTier: 1 } }), BASE_CONTEXT);
      const tier2 = policy.score(candidate({ factContext: { trustTier: 2 } }), BASE_CONTEXT);
      const tier3 = policy.score(candidate({ factContext: { trustTier: 3 } }), BASE_CONTEXT);
      expect(tier1).toBeGreaterThan(tier2);
      expect(tier2).toBeGreaterThan(tier3);
      expect(tier3).toBeGreaterThan(0);
    });
  });

  describe("W_epistemic (non-question ordering)", () => {
    it("ranks stated/decided (full weight) above proposed above opinion", () => {
      const stated = policy.score(candidate({ factContext: { epistemicStatus: "stated" } }), BASE_CONTEXT);
      const decided = policy.score(candidate({ factContext: { epistemicStatus: "decided" } }), BASE_CONTEXT);
      const proposed = policy.score(candidate({ factContext: { epistemicStatus: "proposed" } }), BASE_CONTEXT);
      const opinion = policy.score(candidate({ factContext: { epistemicStatus: "opinion" } }), BASE_CONTEXT);

      expect(stated).toBe(decided); // both "full weight"
      expect(stated).toBeGreaterThan(proposed);
      expect(proposed).toBeGreaterThan(opinion);
      expect(opinion).toBeGreaterThan(0);
    });
  });

  describe("W_staleness", () => {
    // Corrected 2026-08-09 (docs/plans/plan-context-intelligence.md WP2): the
    // gate was previously inverted — undated facts were treated as "fresh
    // forever" and windowed facts decayed. spec-search.md "Ranking model" /
    // spec-fact-context.md axis 2/10 have always specified the opposite:
    // decay applies ONLY to facts with no explicit effective window at all.

    it("decays an undated fact (both bounds null) monotonically with asserted_at age", () => {
      const context: RankingContext = { ...BASE_CONTEXT, asOf: "2027-01-01T00:00:00Z" };
      const recentlyAsserted = policy.score(
        candidate({
          factContext: { assertedAt: "2026-06-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null },
        }),
        context,
      );
      const longAgoAsserted = policy.score(
        candidate({
          factContext: { assertedAt: "2010-06-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null },
        }),
        context,
      );
      expect(recentlyAsserted).toBeGreaterThan(longAgoAsserted);
      expect(longAgoAsserted).toBeGreaterThan(0); // demote, never exclude
    });

    it("decays an undated fact MORE steeply for lower trust tiers, given the same age", () => {
      const context: RankingContext = { ...BASE_CONTEXT, asOf: "2027-01-01T00:00:00Z" };
      const assertedAt = "2015-06-01T00:00:00Z";

      const tier1Score = policy.score(
        candidate({ factContext: { trustTier: 1, assertedAt, effectiveFrom: null, effectiveUntil: null } }),
        context,
      );
      const tier3Score = policy.score(
        candidate({ factContext: { trustTier: 3, assertedAt, effectiveFrom: null, effectiveUntil: null } }),
        context,
      );

      // Isolate the staleness effect from W_trust's own base-tier weight by
      // dividing it back out — what's left is the staleness multiplier
      // itself, which must be strictly smaller (steeper decay) for tier 3.
      const tier1Staleness = tier1Score / DEFAULT_RANKING_WEIGHTS.trust.tier1;
      const tier3Staleness = tier3Score / DEFAULT_RANKING_WEIGHTS.trust.tier3;
      expect(tier3Staleness).toBeLessThan(tier1Staleness);
    });

    it("does not decay a windowed fact whose asOf falls INSIDE the window (gets 1.0)", () => {
      const withinWindow = policy.score(
        candidate({
          baseScore: 1.0, // isolates the staleness multiplier: all other signals are neutral (1.0) under BASE_CONTEXT/BASE_FACT_CONTEXT
          factContext: {
            assertedAt: "2010-01-01T00:00:00Z", // very old assertion — irrelevant once windowed
            effectiveFrom: "2025-01-01T00:00:00Z",
            effectiveUntil: "2027-01-01T00:00:00Z",
          },
        }),
        { ...BASE_CONTEXT, asOf: "2026-06-01T00:00:00Z" }, // inside the window
      );
      expect(withinWindow).toBe(1.0);
    });

    it("does not decay a windowed fact whose asOf falls OUTSIDE the window, reached via include_expired (gets 1.0)", () => {
      const asOf = "2027-01-01T00:00:00Z"; // outside the window below; reachable only via include_expired upstream
      const recentlyExpired = policy.score(
        candidate({
          baseScore: 1.0,
          factContext: {
            assertedAt: "2019-06-01T00:00:00Z",
            effectiveFrom: "2019-01-01T00:00:00Z",
            effectiveUntil: "2020-01-01T00:00:00Z",
          },
        }),
        { ...BASE_CONTEXT, asOf },
      );
      const longExpired = policy.score(
        candidate({
          baseScore: 1.0,
          factContext: {
            assertedAt: "2010-06-01T00:00:00Z",
            effectiveFrom: "2019-01-01T00:00:00Z",
            effectiveUntil: "2020-01-01T00:00:00Z",
          },
        }),
        { ...BASE_CONTEXT, asOf },
      );
      // A window exists on both, so age since assertedAt must NOT affect the
      // score — both get the full no-decay weight (1.0), unlike the old
      // (inverted) behavior where the longer-expired fact would score lower.
      expect(recentlyExpired).toBe(longExpired);
      expect(recentlyExpired).toBe(1.0);
    });

    it("does not decay a half-open window with only effectiveFrom set", () => {
      const halfOpen = policy.score(
        candidate({
          baseScore: 1.0,
          factContext: {
            assertedAt: "2010-01-01T00:00:00Z", // very old — must not matter, a window bound is present
            effectiveFrom: "2025-01-01T00:00:00Z",
            effectiveUntil: null,
          },
        }),
        { ...BASE_CONTEXT, asOf: "2027-01-01T00:00:00Z" },
      );
      expect(halfOpen).toBe(1.0);
    });

    it("does not decay a half-open window with only effectiveUntil set", () => {
      const halfOpen = policy.score(
        candidate({
          baseScore: 1.0,
          factContext: {
            assertedAt: "2010-01-01T00:00:00Z", // very old — must not matter, a window bound is present
            effectiveFrom: null,
            effectiveUntil: "2030-01-01T00:00:00Z",
          },
        }),
        { ...BASE_CONTEXT, asOf: "2027-01-01T00:00:00Z" },
      );
      expect(halfOpen).toBe(1.0);
    });

    it("gives 1.0 at the boundary asOf === assertedAt for an undated fact (zero age)", () => {
      const boundary = policy.score(
        candidate({
          baseScore: 1.0,
          factContext: { assertedAt: "2026-06-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null },
        }),
        { ...BASE_CONTEXT, asOf: "2026-06-01T00:00:00Z" },
      );
      expect(boundary).toBe(1.0);
    });

    // Acceptance scenario (docs/plans/plan-context-intelligence.md WP2): an
    // undated fact asserted in December scores strictly lower in July than
    // an otherwise-identical fact asserted last week.
    it("ranks an undated fact asserted last week ABOVE an otherwise-identical undated fact asserted the previous December", () => {
      const asOf = "2026-07-15T00:00:00Z"; // mid-July

      const assertedLastWeek = policy.score(
        candidate({
          factContext: { assertedAt: "2026-07-08T00:00:00Z", effectiveFrom: null, effectiveUntil: null },
        }),
        { ...BASE_CONTEXT, asOf },
      );
      const assertedLastDecember = policy.score(
        candidate({
          factContext: { assertedAt: "2025-12-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null },
        }),
        { ...BASE_CONTEXT, asOf },
      );

      expect(assertedLastDecember).toBeLessThan(assertedLastWeek);
    });
  });

  describe("W_env_region", () => {
    it("ranks an exact match above a mismatch", () => {
      const match = policy.score(candidate({ factContext: { environment: "production", region: "uk" } }), {
        ...BASE_CONTEXT,
        callerEnvironment: "production",
        callerRegion: "uk",
      });
      const mismatch = policy.score(candidate({ factContext: { environment: "production", region: "uk" } }), {
        ...BASE_CONTEXT,
        callerEnvironment: "staging",
        callerRegion: "us-ny",
      });
      expect(match).toBeGreaterThan(mismatch);
      expect(mismatch).toBeGreaterThan(0); // demote, never exclude
    });

    it("ranks NULL on either side above a mismatch", () => {
      const factNull = policy.score(candidate({ factContext: { environment: null, region: null } }), {
        ...BASE_CONTEXT,
        callerEnvironment: "production",
        callerRegion: "uk",
      });
      const callerNull = policy.score(candidate({ factContext: { environment: "production", region: "uk" } }), {
        ...BASE_CONTEXT,
        callerEnvironment: undefined,
        callerRegion: undefined,
      });
      const mismatch = policy.score(candidate({ factContext: { environment: "production", region: "uk" } }), {
        ...BASE_CONTEXT,
        callerEnvironment: "staging",
        callerRegion: "us-ny",
      });
      expect(factNull).toBeGreaterThan(mismatch);
      expect(callerNull).toBeGreaterThan(mismatch);
    });
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11; spec-search.md "Ranking model" W_components
  // row; Assumption A5) — mirrors "W_env_region" above.
  describe("W_components", () => {
    it("ranks overlapping components above disjoint components (demote, never exclude)", () => {
      const overlap = policy.score(candidate({ factContext: { components: ["billing"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing"],
      });
      const disjoint = policy.score(candidate({ factContext: { components: ["auth"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing"],
      });
      expect(overlap).toBeGreaterThan(disjoint);
      expect(disjoint).toBeGreaterThan(0);
    });

    it("boosts on ANY overlapping component even when the lists also differ elsewhere", () => {
      const partialOverlap = policy.score(candidate({ factContext: { components: ["billing", "reporting"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing", "auth"],
      });
      const disjoint = policy.score(candidate({ factContext: { components: ["reporting"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing", "auth"],
      });
      expect(partialOverlap).toBeGreaterThan(disjoint);
    });

    it("treats an empty components array on the FACT side as neutral (same score as an overlap)", () => {
      const overlap = policy.score(candidate({ factContext: { components: ["billing"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing"],
      });
      const factEmpty = policy.score(candidate({ factContext: { components: [] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing"],
      });
      expect(factEmpty).toBe(overlap);
    });

    it("treats an empty/undefined caller components list as neutral (same score as an overlap)", () => {
      const overlap = policy.score(candidate({ factContext: { components: ["billing"] } }), {
        ...BASE_CONTEXT,
        callerComponents: ["billing"],
      });
      const callerUndefined = policy.score(candidate({ factContext: { components: ["billing"] } }), {
        ...BASE_CONTEXT,
        callerComponents: undefined,
      });
      const callerEmpty = policy.score(candidate({ factContext: { components: ["billing"] } }), {
        ...BASE_CONTEXT,
        callerComponents: [],
      });
      expect(callerUndefined).toBe(overlap);
      expect(callerEmpty).toBe(overlap);
    });

    // Acceptance criterion (WP4): "a fact tagged components: [billing]
    // outranks an otherwise-identical fact tagged [auth] for a query context
    // carrying components: [billing], and neither is excluded."
    it("acceptance: components:[billing] outranks components:[auth] for a caller carrying components:[billing]; neither is excluded", () => {
      const billing = candidate({
        ref: { type: "chunk", id: "billing-fact" },
        baseScore: 0.8,
        factContext: { components: ["billing"] },
      });
      const auth = candidate({
        ref: { type: "chunk", id: "auth-fact" },
        baseScore: 0.8,
        factContext: { components: ["auth"] },
      });
      const context: RankingContext = { ...BASE_CONTEXT, callerComponents: ["billing"] };

      const billingScore = policy.score(billing, context);
      const authScore = policy.score(auth, context);

      expect(billingScore).toBeGreaterThan(authScore);
      expect(billingScore).toBeGreaterThan(0);
      expect(authScore).toBeGreaterThan(0); // demoted, never excluded
    });
  });

  describe("determinism and total order (correctness property)", () => {
    const candidates: CandidateHit[] = [
      candidate({ ref: { type: "chunk", id: "b" }, baseScore: 0.9, factContext: { trustTier: 1 } }),
      candidate({ ref: { type: "chunk", id: "a" }, baseScore: 0.9, factContext: { trustTier: 1 } }), // tie with above on score
      candidate({ ref: { type: "chunk", id: "z" }, baseScore: 0.5, factContext: { trustTier: 3 } }),
      candidate({ ref: { type: "proposition", id: "m" }, baseScore: 0.7, factContext: { trustTier: 2 } }),
    ];

    it("produces the identical order across repeated calls given the same inputs", () => {
      const first = policy.rank(candidates, BASE_CONTEXT).map((r) => r.ref);
      const second = policy.rank(candidates, BASE_CONTEXT).map((r) => r.ref);
      expect(second).toEqual(first);
    });

    it("orders strictly by final_score descending", () => {
      const ranked = policy.rank(candidates, BASE_CONTEXT);
      for (let i = 1; i < ranked.length; i++) {
        expect(ranked[i - 1].score).toBeGreaterThanOrEqual(ranked[i].score);
      }
    });

    it("breaks exact score ties by ref ascending", () => {
      const tied: CandidateHit[] = [
        candidate({ ref: { type: "chunk", id: "b" }, baseScore: 0.9, factContext: null }),
        candidate({ ref: { type: "chunk", id: "a" }, baseScore: 0.9, factContext: null }),
      ];
      const ranked = policy.rank(tied, BASE_CONTEXT);
      expect(ranked[0].score).toBe(ranked[1].score);
      expect(ranked.map((r) => r.ref.id)).toEqual(["a", "b"]);
    });
  });

  // docs/plans/plan-cross-encoder-reranking.md Phase 3 — compareScoredResults
  // was extracted out of RankingPolicy.rank's inline `.sort` as a pure
  // refactor. This asserts rank's output is byte-identical to what the
  // pre-extraction inline comparator would have produced, independently
  // re-derived here (never calling compareScoredResults itself, so this
  // isn't circular).
  describe("compareScoredResults extraction (pure refactor regression)", () => {
    it("RankingPolicy.rank's output order is unchanged after the extraction", () => {
      const mixedCandidates: CandidateHit[] = [
        candidate({ ref: { type: "chunk", id: "b" }, baseScore: 0.9, factContext: { trustTier: 1 } }),
        candidate({ ref: { type: "chunk", id: "a" }, baseScore: 0.9, factContext: { trustTier: 1 } }),
        candidate({ ref: { type: "proposition", id: "z" }, baseScore: 0.5, factContext: { trustTier: 3 } }),
        candidate({ ref: { type: "chunk", id: "m" }, baseScore: 0.7, factContext: { trustTier: 2 } }),
        candidate({ ref: { type: "summary", id: "n" }, baseScore: 0.9, factContext: null }),
      ];

      const ranked = policy.rank(mixedCandidates, BASE_CONTEXT);

      function refKey(ref: { type: string; id: string }): string {
        return `${ref.type}:${ref.id}`;
      }
      const expected = mixedCandidates
        .map((c) => ({ ref: c.ref, score: policy.score(c, BASE_CONTEXT) }))
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : refKey(a.ref).localeCompare(refKey(b.ref))))
        .map((r) => r.ref);

      expect(ranked.map((r) => r.ref)).toEqual(expected);
    });
  });

  // spec-search.md decision 6 / spec-reconciliation.md decision 6:
  // conflictFlag is an annotation carried straight through to ScoredResult,
  // never a ranking signal — extends the same "determinism and total order"
  // rank()-output coverage above with the one field that block didn't yet
  // assert on.
  describe("conflictFlag pass-through (annotation, never a ranking signal)", () => {
    const populatedFlag: ConflictFlag = {
      conflictsWith: { type: "chunk", id: "other-chunk-id" },
      detectedAt: "2026-02-01T00:00:00Z",
    };

    it("flows a populated conflictFlag from CandidateHit to ScoredResult unchanged", () => {
      const hit = candidate({ ref: { type: "chunk", id: "c1" }, conflictFlag: populatedFlag });
      const [result] = policy.rank([hit], BASE_CONTEXT);
      expect(result.conflictFlag).toEqual(populatedFlag);
    });

    it("flows a null conflictFlag from CandidateHit to ScoredResult unchanged", () => {
      const hit = candidate({ ref: { type: "chunk", id: "c1" }, conflictFlag: null });
      const [result] = policy.rank([hit], BASE_CONTEXT);
      expect(result.conflictFlag).toBeNull();
    });

    it("never uses conflictFlag as a scoring input — two otherwise-identical candidates score identically regardless of conflictFlag", () => {
      const withFlag = candidate({ ref: { type: "chunk", id: "a" }, conflictFlag: populatedFlag });
      const withoutFlag = candidate({ ref: { type: "chunk", id: "a" }, conflictFlag: null });
      expect(policy.score(withFlag, BASE_CONTEXT)).toBe(policy.score(withoutFlag, BASE_CONTEXT));
    });
  });

  // plan-container-indexing-policy.md Phase 5 — plain-data pass-through, never a scoring input.
  describe("llmEnrichment pass-through (container policy stamp, never a ranking signal)", () => {
    it.each([true, false])("flows %s from CandidateHit to ScoredResult unchanged", (stamp) => {
      const [result] = policy.rank([candidate({ ref: { type: "chunk", id: "c1" }, llmEnrichment: stamp })], BASE_CONTEXT);
      expect(result.llmEnrichment).toBe(stamp);
    });

    it("leaves llmEnrichment absent (unknown) when the candidate has none, so old shapes are unchanged", () => {
      const [result] = policy.rank([candidate({ ref: { type: "chunk", id: "c1" } })], BASE_CONTEXT);
      expect("llmEnrichment" in result).toBe(false);
    });

    it("scores identically regardless of the stamp", () => {
      const flagged = candidate({ ref: { type: "chunk", id: "a" }, llmEnrichment: false });
      const open = candidate({ ref: { type: "chunk", id: "a" }, llmEnrichment: true });
      expect(policy.score(flagged, BASE_CONTEXT)).toBe(policy.score(open, BASE_CONTEXT));
    });
  });

  // docs/plans/plan-agent-notes.md Phase 4 (spec-agent-notes.md D3): the `note:<slug>` scope kind.
  describe("W_scope - note: scopes", () => {
    const W = DEFAULT_RANKING_WEIGHTS.scope;
    const noteScore = (factScopes: string[], callerScopes: string[] | undefined, tier: 1 | 2 | 3 = 1): number =>
      policy.score(candidate({ factContext: { scopes: factScopes, trustTier: tier } }), { ...BASE_CONTEXT, callerScopes });

    it("gives a note the same-repo weight when the caller holds the same note: scope", () => {
      expect(noteScore(["note:foo"], ["note:foo"])).toBeCloseTo(0.8 * W.noteSameRepo!, 10);
    });

    it.each([
      ["a different repo", ["note:bar"]],
      ["no caller scopes", undefined],
      ["an empty caller list", []],
      ["a project scope only", ["project:x"]],
    ])("gives a note the other weight for %s (never scopeNoFilter.project or differentProject)", (_label, caller) => {
      expect(noteScore(["note:foo"], caller)).toBeCloseTo(0.8 * W.noteOther!, 10);
    });

    it("treats note:_ as other even when the caller passes note:_", () => {
      expect(noteScore(["note:_"], ["note:_"])).toBeCloseTo(0.8 * W.noteOther!, 10);
    });

    it("ranks same-repo above other-repo notes", () => {
      expect(noteScore(["note:foo"], ["note:foo"])).toBeGreaterThan(noteScore(["note:bar"], ["note:foo"]));
    });

    it("keeps noteSameRepo x tier 3 below global x tier 3 and below any same-project document", () => {
      const note = noteScore(["note:foo"], ["note:foo", "project:p"], 3);
      expect(note).toBeLessThan(noteScore(["global"], ["note:foo", "project:p"], 3));
      expect(note).toBeLessThan(noteScore(["project:p"], ["note:foo", "project:p"], 3));
      expect(noteScore(["note:foo"], ["note:foo"], 3)).toBeLessThan(noteScore(["global"], ["note:foo"], 3));
    });

    it("leaves non-note documents on the no-scope branch when the caller list is only note: scopes", () => {
      for (const facts of [["global"], ["group:g"], ["project:p"]]) {
        expect(noteScore(facts, ["note:x"])).toBe(noteScore(facts, undefined));
      }
    });

    it("splits note: scopes off a mixed caller list without changing non-note weights", () => {
      for (const facts of [["global"], ["group:g"], ["project:y"], ["project:z"]]) {
        expect(noteScore(facts, ["note:x", "project:y"])).toBe(noteScore(facts, ["project:y"]));
      }
    });

    it("compiles and scores with weights that omit the optional note weights", () => {
      const legacy = new RankingPolicy({
        ...DEFAULT_RANKING_WEIGHTS,
        scope: { exactProject: 1, group: 0.95, global: 0.85, differentProject: 0.25 },
      });
      expect(legacy.score(candidate({ factContext: { scopes: ["note:a"] } }), { ...BASE_CONTEXT, callerScopes: ["note:a"] })).toBeCloseTo(
        0.8 * DEFAULT_RANKING_WEIGHTS.scope.noteSameRepo!,
        10,
      );
    });
  });
});
