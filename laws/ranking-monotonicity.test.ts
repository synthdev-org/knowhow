// lexlegis law for ranking monotonicity (docs/specs/spec-search.md "Ranking model";
// spec-fact-context.md axes 2/10; packages/search/src/domain/ranking-policy.ts). Real RankingPolicy,
// no fakes needed (pure domain, no ports).
// Invariants, all "all else equal":
//   M1 raising a fact's trust tier (3 -> 2 -> 1) never lowers its score or its rank position;
//   M2 making a fact more recent (later assertedAt) never lowers its score or rank position;
//   M3 a successor (same content/scope/etc., trust >= and assertedAt >= its predecessor) never scores
//      below the superseded fact, and whenever the scores differ the rank order agrees.
// Supersession itself is a hard filter inside indexing (not a ranking input), so M3 is stated as the
// ranking-level corollary of M1+M2. Score ties are broken by ref (not a recency signal), so equal-score
// pairs (e.g. windowed facts, which do not decay) are not asserted on order.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { CandidateHit, FactContext } from "@knowhow/indexing";
import { RankingPolicy, type RankingContext } from "../packages/search/src/domain/ranking-policy.ts";

const DAY = 86_400_000;
const AS_OF = "2026-12-01T00:00:00Z";
const AS_OF_MS = Date.parse(AS_OF);
const CTX: RankingContext = { asOf: AS_OF, callerScopes: ["project:go"], isQuestionSeekingQuery: false };
const STATUSES = ["stated", "decided", "proposed", "opinion"] as const;
const SCOPES = [["project:go"], ["global"], ["group:eng"], ["project:other"]] as const;

interface Spec {
  id: string;
  base: number;
  tier: 1 | 2 | 3;
  ageDays: number;
  windowed: boolean;
  status: (typeof STATUSES)[number];
  scopes: readonly string[];
}

function hit(s: Spec): CandidateHit {
  const fc: FactContext = {
    scopes: [...s.scopes],
    assertedAt: new Date(AS_OF_MS - s.ageDays * DAY).toISOString(),
    effectiveFrom: s.windowed ? "2020-01-01T00:00:00Z" : null,
    effectiveUntil: null,
    recurrence: null,
    epistemicStatus: s.status,
    trustTier: s.tier,
    sensitivity: "internal",
    environment: null,
    region: null,
    components: [],
  };
  return { ref: { type: "chunk", id: s.id }, content: s.id, baseScore: s.base, summary: null, matchedExcerpt: null, factContext: fc, conflictFlag: null } as CandidateHit;
}

class RankingMonotonicityLaw extends Law {
  policy = new RankingPolicy();
  pool: Spec[] = [];
  next = 0;
  violations: string[] = [];

  given() {
    this.pool = [];
    this.next = 0;
    this.violations = [];
  }

  score(s: Spec) {
    return this.policy.score(hit(s), CTX);
  }
  position(id: string) {
    return this.policy.rank(this.pool.map(hit), CTX).findIndex((r) => r.ref.id === id);
  }
  // Applies `mutate` to pool[i] and checks score and rank position did not get worse.
  improve(i: number, what: string, mutate: (s: Spec) => Spec) {
    const before = this.pool[i]!;
    const [s0, p0] = [this.score(before), this.position(before.id)];
    this.pool[i] = mutate(before);
    const [s1, p1] = [this.score(this.pool[i]!), this.position(before.id)];
    if (s1 < s0) this.violations.push(`${what} ${before.id}: score ${s0} -> ${s1}`);
    if (p1 > p0) this.violations.push(`${what} ${before.id}: rank position ${p0} -> ${p1}`);
  }

  actions() {
    return [
      action(
        "addFact",
        { base: Gen.int(1, 10), tier: Gen.choice([1, 2, 3] as const), age: Gen.int(0, 2000), windowed: Gen.bool(), status: Gen.choice(STATUSES), scopes: Gen.choice(SCOPES) },
        ({ base, tier, age, windowed, status, scopes }) => {
          this.pool.push({ id: `f${String(this.next++).padStart(3, "0")}`, base: base / 10, tier, ageDays: age, windowed, status, scopes });
        },
      ).when(() => this.pool.length < 8),

      action("raiseTrust", { i: Gen.int(0, 7) }, ({ i }) => {
        i %= this.pool.length;
        this.improve(i, "raiseTrust", (s) => ({ ...s, tier: Math.max(1, s.tier - 1) as 1 | 2 | 3 }));
      }).when(() => this.pool.length > 0),

      action("makeNewer", { i: Gen.int(0, 7), days: Gen.int(0, 1500) }, ({ i, days }) => {
        i %= this.pool.length;
        this.improve(i, "makeNewer", (s) => ({ ...s, ageDays: Math.max(0, s.ageDays - days) }));
      }).when(() => this.pool.length > 0),

      // Successor: same everything, trust no worse, asserted no earlier. Predecessor stays in the pool.
      action("addSuccessor", { i: Gen.int(0, 7), lift: Gen.int(0, 2), days: Gen.int(0, 1500) }, ({ i, lift, days }) => {
        const old = this.pool[i % this.pool.length]!;
        const succ: Spec = { ...old, id: `f${String(this.next++).padStart(3, "0")}`, tier: Math.max(1, old.tier - lift) as 1 | 2 | 3, ageDays: Math.max(0, old.ageDays - days) };
        this.pool.push(succ);
        const [so, ss] = [this.score(old), this.score(succ)];
        if (ss < so) this.violations.push(`superseded ${old.id} (${so}) scores above successor ${succ.id} (${ss})`);
        const ranked = this.policy.rank(this.pool.map(hit), CTX).map((r) => r.ref.id);
        if (ss > so && ranked.indexOf(old.id) < ranked.indexOf(succ.id)) this.violations.push(`superseded ${old.id} ranked above higher-scoring successor ${succ.id}`);
      }).when(() => this.pool.length > 0 && this.pool.length < 8),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new RankingMonotonicityLaw());
