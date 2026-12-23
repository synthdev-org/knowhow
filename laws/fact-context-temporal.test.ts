// lexlegis law (stateful property test) for fact-context temporal semantics
// (docs/specs/spec-fact-context.md axis 2/10 "Retrieval requirements"; indexing/domain
// isWithinTemporalWindow, search/domain RankingPolicy W_staleness). Pure domain functions, no ports.
//
// Oracle: independent day-offset / "MM-DD" string arithmetic (no shared helpers with production).
//  - default (no flags): in-window iff from <= asOf <= until (null = unbounded); recurring ('annual',
//    both bounds) iff asOf's MM-DD lies in the anchor's MM-DD span, wrap-around included.
//  - includeExpired admits everything; includePastExpired admits everything except a not-yet-effective
//    plain window. Both only ever WIDEN the default result.
//  - staleness: a windowed fact never decays; an undated fact's score never increases as asOf advances.
// NOT covered here: "superseded facts excluded" is a SQL-only predicate (pg-index-query.ts), see
// laws/db for DB-backed coverage.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { isWithinTemporalWindow } from "../packages/indexing/src/domain/index-query-filters.ts";
import type { CandidateHit, FactContext } from "../packages/indexing/src/domain/dtos.ts";
import { RankingPolicy } from "../packages/search/src/domain/ranking-policy.ts";

const BASE = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const iso = (d: number) => new Date(BASE + d * DAY).toISOString();
const mmdd = (d: number) => iso(d).slice(5, 10); // "MM-DD"

interface Fact {
  from: number | null; // day offsets; null = unbounded
  until: number | null;
  recurrence: "annual" | null;
}

function oracle(f: Fact, asOf: number, includeExpired: boolean, includePast: boolean): boolean {
  if (includeExpired) return true;
  const recurring = f.recurrence === "annual" && f.from !== null && f.until !== null;
  let inWin: boolean;
  if (recurring) {
    const [a, lo, hi] = [mmdd(asOf), mmdd(f.from!), mmdd(f.until!)];
    inWin = lo <= hi ? a >= lo && a <= hi : a >= lo || a <= hi;
  } else {
    inWin = (f.from === null || f.from <= asOf) && (f.until === null || asOf <= f.until);
  }
  if (inWin) return true;
  if (includePast) return recurring || f.from === null || !(f.from > asOf);
  return false;
}

function fc(f: Fact, assertedAt: number): FactContext {
  return {
    scopes: [],
    assertedAt: iso(assertedAt),
    effectiveFrom: f.from === null ? null : iso(f.from),
    effectiveUntil: f.until === null ? null : iso(f.until),
    recurrence: f.recurrence,
    epistemicStatus: "stated",
    trustTier: 2,
    sensitivity: "internal",
    environment: null,
    region: null,
    components: [],
  };
}

const policy = new RankingPolicy();
function score(f: Fact, assertedAt: number, asOf: number): number {
  const hit: CandidateHit = {
    ref: { type: "chunk", id: "x" },
    content: "c",
    baseScore: 0.8,
    factContext: fc(f, assertedAt),
    summary: null,
    matchedExcerpt: null,
    conflictFlag: null,
  };
  return policy.score(hit, { asOf: iso(asOf), isQuestionSeekingQuery: false });
}

const day = Gen.int(-400, 800);

class FactContextTemporalLaw extends Law {
  fact: Fact = { from: null, until: null, recurrence: null };
  asOf = 0;
  assertedAt = -100;
  violations: string[] = [];

  given() {
    this.fact = { from: null, until: null, recurrence: null };
    this.asOf = 0;
    this.assertedAt = -100;
    this.violations = [];
  }

  actions() {
    return [
      action(
        "setFact",
        {
          from: day,
          span: Gen.int(0, 500),
          hasFrom: Gen.bool(),
          hasUntil: Gen.bool(),
          recurring: Gen.bool(),
          reversed: Gen.bool(),
        },
        ({ from, span, hasFrom, hasUntil, recurring, reversed }) => {
          // reversed + recurring exercises year-boundary wrap-around (until's MM-DD < from's MM-DD).
          const until = reversed ? from - span : from + span;
          this.fact = {
            from: hasFrom ? from : null,
            until: hasUntil ? until : null,
            recurrence: recurring ? "annual" : null,
          };
          // Plain windows must have from <= until; swap if the generator inverted them.
          if (!recurring && this.fact.from !== null && this.fact.until !== null && this.fact.from > this.fact.until) {
            [this.fact.from, this.fact.until] = [this.fact.until, this.fact.from];
          }
        },
      ),
      action("setAsOf", { d: day }, ({ d }) => {
        this.asOf = d;
      }),
      action("setAssertedAt", { d: day }, ({ d }) => {
        this.assertedAt = d;
      }),
      action("probe", { asOf: day }, ({ asOf }) => {
        const f = this.fact;
        const w = (ie: boolean, ip: boolean) =>
          isWithinTemporalWindow(
            iso(asOf),
            f.from === null ? null : iso(f.from),
            f.until === null ? null : iso(f.until),
            ie,
            f.recurrence,
            ip,
          );
        const def = w(false, false);
        const past = w(false, true);
        const exp = w(true, false);
        const tag = `fact=${JSON.stringify(f)} asOf=${asOf}`;
        if (def !== oracle(f, asOf, false, false)) this.violations.push(`default window wrong: got ${def} ${tag}`);
        if (past !== oracle(f, asOf, false, true)) this.violations.push(`includePastExpired wrong: got ${past} ${tag}`);
        if (!exp) this.violations.push(`includeExpired excluded a fact ${tag}`);
        if (def && !past) this.violations.push(`includePastExpired narrowed the default result ${tag}`);
        if (past && !exp) this.violations.push(`includeExpired narrower than includePastExpired ${tag}`);
        if (w(true, true) !== true) this.violations.push(`both flags excluded a fact ${tag}`);
        // Not-yet-effective plain facts stay hidden from the historical widening.
        if (f.recurrence === null && f.from !== null && f.from > asOf && past) this.violations.push(`historical widening admitted a future fact ${tag}`);
      }),
      action("advanceClock", { by: Gen.int(1, 600) }, ({ by }) => {
        const f = this.fact;
        const s1 = score(f, this.assertedAt, this.asOf);
        const s2 = score(f, this.assertedAt, this.asOf + by);
        const windowed = f.from !== null || f.until !== null;
        if (windowed && s1 !== s2) this.violations.push(`windowed fact decayed: ${s1} -> ${s2} fact=${JSON.stringify(f)}`);
        if (!windowed && s2 > s1 + 1e-12) this.violations.push(`undated fact score rose with age: ${s1} -> ${s2}`);
        // Decay must actually bite (a constant-1 weight would satisfy "never rises"): strictly lower once the fact is
        // older at the later clock; age is clamped at 0 so equal while asOf precedes assertedAt.
        const aged = Math.max(0, this.asOf + by - this.assertedAt) > Math.max(0, this.asOf - this.assertedAt);
        if (!windowed && aged && !(s2 < s1)) this.violations.push(`undated fact did not decay: ${s1} -> ${s2}`);
        this.asOf += by;
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new FactContextTemporalLaw());
