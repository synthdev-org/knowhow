// ReconciliationSweep — the whole module's one use case (spec-reconciliation.md
// "Design" decisions 1-4, "Non-functional requirements", "Observability").
// Operationally modeled on indexing/'s RAPTOR/community-detection batch jobs
// (spec-reconciliation.md "Prior art") — a periodic, per-tenant, re-runnable
// batch job with its own scheduling loop (adapters/scheduler/
// reconciliation-scheduler.ts) and NO business logic in the scheduler
// itself, same split as app/detect-communities.ts +
// adapters/scheduler/community-detection-scheduler.ts.
//
// Pipeline, one execute(tenantId) call:
//   1. Resolve tenant usability (tenancy/'s TenantResolver) — skip, don't
//      throw, if not ok (same degrade-not-crash stance the scheduler itself
//      uses for a per-tenant failure, applied one level up here too).
//   2. Page through ReconciliationSource.listFactIds to get this run's seed
//      fact ids — ONE PAGE PER SWEEP, not an attempt to exhaust the whole
//      tenant's fact store (design note below).
//   3. For each seed, findConflictCandidates + score each candidate via
//      domain/pre-filter.ts; keep those above preFilterThreshold.
//   4. Sort every above-threshold candidate (across every seed) by score
//      descending and cap at maxJudgmentsPerRun (Non-functional
//      requirements' cost guardrail: "excess candidates simply wait for the
//      next sweep, ordered by the pre-filter's score").
//   5. For each candidate within the cap: fetch both facts' full content,
//      call ConflictJudge, re-validate the output
//      (domain/judgment-validation.ts), and dispatch exactly one
//      ReconciliationSource write per disposition.
//
// DESIGN NOTE — why one page per sweep, not "walk every fact": this spec's
// Goals are explicit ("Bound the work: never scan the whole fact store on
// every run") and Non-functional requirements' guardrail already caps LLM
// judgment calls per run — bounding candidate-seed enumeration the same way
// keeps a single sweep's own read-side cost predictable regardless of
// tenant corpus size. A seed fact not covered by this run's page is simply
// covered by a LATER sweep — `listFactIds`'s own "most-recently-asserted
// first" ordering means fresher facts (the ones most likely to be actively
// queried, and therefore most valuable to keep conflict-free) are
// prioritized without this use case needing its own recency logic on top.
//
// RESOLVED (2026-08-06, acceptance criterion 6 verification pass): this use
// case used to always pass `false` for the pre-filter's "prior unresolved-
// conflict flag" signal, because `ReconciliationSource` exposed no read for
// "does this pair already have an active unresolved fact_conflicts row."
// `ReconciliationSource.hasPriorConflictFlag` (packages/indexing/src/domain/
// ports.ts) closes that gap — queried once per candidate below, alongside
// the try/catch that already wraps this candidate's scoring step.

import type { ConflictJudge, ConflictJudgeFact, ConflictJudgment } from "@knowhow/enrichment";
import type { FactWithContent, ReconciliationSource } from "@knowhow/indexing";
import type { TenantResolver } from "@knowhow/tenancy";

import { validateJudgment } from "../domain/judgment-validation.js";
import { meetsPreFilterThreshold, scorePreFilterCandidate } from "../domain/pre-filter.js";

export interface DispositionCounts {
  supersede: number;
  split_scope: number;
  unresolved: number;
}

/** Per-sweep metrics (spec-reconciliation.md "Observability"). */
export interface SweepSummary {
  tenantId: string;
  /** Wall-clock duration of this `execute()` call, in milliseconds. */
  durationMs: number;
  /** Total candidates returned by `findConflictCandidates`, summed across
   * every seed this run processed — BEFORE pre-filtering. */
  candidatesGenerated: number;
  /** Candidates whose pre-filter score met `preFilterThreshold` — counted
   * regardless of whether they were actually judged this run (the
   * `maxJudgmentsPerRun` cap may leave some waiting for the next sweep). */
  candidatesAboveThreshold: number;
  /** `ConflictJudge.judgeConflict` calls actually attempted this run
   * (whether they succeeded, threw, or returned a judgment
   * `validateJudgment` rejected — `judgeFailures` below is the failing
   * subset of this count, not a separate population). */
  judgmentsRun: number;
  dispositionCounts: DispositionCounts;
  /** Count of `ConflictJudge` calls that failed/threw, PLUS judgments that
   * came back but were rejected by `validateJudgment`, PLUS individual
   * `narrowFactScope` calls rejected by decision 4's narrow-only rule
   * (spec-reconciliation.md Observability: "a count of ConflictJudge calls
   * that failed/timed out or returned an output ... validation rejected"
   * — narrow-only rejections are folded into this same counter since they
   * are exactly the same shape of "an automated write this run could not
   * safely make," not a fourth separate metric). */
  judgeFailures: number;
}

/** One "this pair is worth a bad-day log line" event — every failure mode
 * this use case degrades from (a bad seed, a bad candidate, a failed/
 * rejected judgment, a rejected scope-narrowing) reports through this one
 * shape so a caller can wire a single observability sink, same convention
 * as detect-communities.ts's `onCommunityFailure`. */
export interface SweepDegradeEvent {
  stage: "candidate-generation" | "candidate-scoring" | "judge-call" | "judgment-validation" | "narrow-scope" | "pair-processing";
  tenantId: string;
  seedId?: string;
  candidateId?: string;
  error: unknown;
}

export interface ReconciliationSweepDeps {
  reconciliationSource: ReconciliationSource;
  conflictJudge: ConflictJudge;
  tenantResolver: TenantResolver;
  /** Non-functional requirements' `RECONCILIATION_MAX_JUDGMENTS_PER_RUN`
   * cost guardrail — per tenant, per sweep. */
  maxJudgmentsPerRun: number;
  /** Decision 2's configurable pre-filter threshold — a
   * `scorePreFilterCandidate` output at or above this value proceeds to an
   * LLM judgment. */
  preFilterThreshold: number;
  /** `findConflictCandidates`'s own per-seed `limit`. */
  findCandidatesLimit: number;
  /** `listFactIds`'s per-sweep page size (design note above — one page per
   * sweep, not the whole tenant fact store). */
  listFactIdsPageSize: number;
  /** Called once per degrade event. Defaults to `console.warn`. Overridable
   * in tests to assert on the degrade path instead of just its silent
   * effect (same convention as `DetectCommunitiesDeps.onCommunityFailure`). */
  onDegrade?: (event: SweepDegradeEvent) => void;
}

function defaultOnDegrade(event: SweepDegradeEvent): void {
  const seedSuffix = event.seedId ? `, seed=${event.seedId}` : "";
  const candidateSuffix = event.candidateId ? `, candidate=${event.candidateId}` : "";
  // eslint-disable-next-line no-console
  console.warn(
    `reconciliation/: sweep degraded at stage "${event.stage}" (tenant=${event.tenantId}${seedSuffix}${candidateSuffix}) — will retry next sweep`,
    event.error,
  );
}

function emptyDispositionCounts(): DispositionCounts {
  return { supersede: 0, split_scope: 0, unresolved: 0 };
}

function toConflictJudgeFact(fact: FactWithContent): ConflictJudgeFact {
  return {
    id: fact.id,
    content: fact.content,
    context: {
      scopes: fact.context.scopes,
      assertedAt: fact.context.assertedAt,
      epistemicStatus: fact.context.epistemicStatus,
      trustTier: fact.context.trustTier,
      sensitivity: fact.context.sensitivity,
    },
  };
}

interface ScoredCandidate {
  seedId: string;
  candidateFact: FactWithContent;
  score: number;
}

export class ReconciliationSweep {
  constructor(private readonly deps: ReconciliationSweepDeps) {}

  async execute(tenantId: string): Promise<SweepSummary> {
    const startedAtMs = Date.now();
    const onDegrade = this.deps.onDegrade ?? defaultOnDegrade;

    const summary: SweepSummary = {
      tenantId,
      durationMs: 0,
      candidatesGenerated: 0,
      candidatesAboveThreshold: 0,
      judgmentsRun: 0,
      dispositionCounts: emptyDispositionCounts(),
      judgeFailures: 0,
    };

    // Step 1: tenant usability — skip, never throw, matching how the
    // scheduler itself degrades per-tenant (spec-reconciliation.md's own
    // "same shape as RAPTOR/community-detection" precedent, applied one
    // level up: a single unusable tenant must never even attempt a sweep,
    // let alone abort the process).
    const resolution = await this.deps.tenantResolver.resolve(tenantId);
    if (!resolution.ok) {
      summary.durationMs = Date.now() - startedAtMs;
      return summary;
    }

    // Step 2: one bounded page of seed fact ids (design note above).
    const seedPage = await this.deps.reconciliationSource.listFactIds({
      tenantId,
      limit: this.deps.listFactIdsPageSize,
    });

    // Step 3: candidate generation + pre-filter scoring, per seed. Each
    // seed's own candidate-generation/scoring is independently degraded —
    // one bad seed (or one bad candidate within a seed) must never prevent
    // the rest of this run's seeds from being processed.
    const scored: ScoredCandidate[] = [];

    for (const seedId of seedPage.items) {
      await this.scoreCandidatesForSeed(tenantId, seedId, summary, scored, onDegrade);
    }

    summary.candidatesAboveThreshold = scored.length;

    // Step 4: order by score descending, cap at maxJudgmentsPerRun
    // (Non-functional requirements' cost guardrail). Candidates beyond the
    // cap are left for the next sweep — they were already counted above in
    // candidatesAboveThreshold.
    const toJudge = [...scored].sort((a, b) => b.score - a.score).slice(0, Math.max(0, this.deps.maxJudgmentsPerRun));

    // Step 5: judge + dispatch. Seed facts are fetched lazily and cached —
    // many candidates can share one seed within a run.
    const seedFactCache = new Map<string, FactWithContent | null>();

    for (const candidate of toJudge) {
      try {
        await this.judgeAndDispatch(tenantId, candidate, seedFactCache, summary, onDegrade);
      } catch (error) {
        // Defense in depth: judgeAndDispatch already catches every failure
        // mode it knows about (judge-call, judgment-validation,
        // narrow-scope) — this outer catch exists only so a genuinely
        // unanticipated error (e.g. recordSupersession/flagConflict itself
        // throwing) still degrades this ONE pair rather than aborting the
        // rest of the run, same shape as detect-communities.ts's
        // per-community try/catch.
        onDegrade({ stage: "pair-processing", tenantId, seedId: candidate.seedId, candidateId: candidate.candidateFact.id, error });
      }
    }

    summary.durationMs = Date.now() - startedAtMs;
    return summary;
  }

  /** Step 3 per-seed body: generate candidates, score each, push those
   * meeting the pre-filter threshold onto `scored`. Split out of `execute`
   * purely to keep `execute`'s own cognitive complexity within the
   * project's limit — no behavior change from the inline version. */
  private async scoreCandidatesForSeed(
    tenantId: string,
    seedId: string,
    summary: SweepSummary,
    scored: ScoredCandidate[],
    onDegrade: (event: SweepDegradeEvent) => void,
  ): Promise<void> {
    let candidates: Array<{ factId: string; similarity: number; fanIn: number }>;
    try {
      candidates = await this.deps.reconciliationSource.findConflictCandidates({
        tenantId,
        factId: seedId,
        limit: this.deps.findCandidatesLimit,
      });
    } catch (error) {
      onDegrade({ stage: "candidate-generation", tenantId, seedId, error });
      return;
    }

    summary.candidatesGenerated += candidates.length;

    for (const candidate of candidates) {
      try {
        const candidateFact = await this.deps.reconciliationSource.getFactWithContent({
          tenantId,
          factId: candidate.factId,
        });
        if (candidateFact === null) {
          // Deleted mid-sweep — nothing to score or judge.
          continue;
        }

        const hasPriorFlag = await this.deps.reconciliationSource.hasPriorConflictFlag({
          tenantId,
          factAId: seedId,
          factBId: candidate.factId,
        });

        const score = scorePreFilterCandidate(
          { similarity: candidate.similarity, fanIn: candidate.fanIn },
          {
            assertedAt: candidateFact.context.assertedAt,
            effectiveUntil: candidateFact.context.effectiveUntil,
            trustTier: candidateFact.context.trustTier,
          },
          hasPriorFlag,
        );

        if (meetsPreFilterThreshold(score, this.deps.preFilterThreshold)) {
          scored.push({ seedId, candidateFact, score });
        }
      } catch (error) {
        onDegrade({ stage: "candidate-scoring", tenantId, seedId, candidateId: candidate.factId, error });
      }
    }
  }

  private async judgeAndDispatch(
    tenantId: string,
    candidate: ScoredCandidate,
    seedFactCache: Map<string, FactWithContent | null>,
    summary: SweepSummary,
    onDegrade: (event: SweepDegradeEvent) => void,
  ): Promise<void> {
    let seedFact = seedFactCache.get(candidate.seedId);
    if (seedFact === undefined) {
      seedFact = await this.deps.reconciliationSource.getFactWithContent({ tenantId, factId: candidate.seedId });
      seedFactCache.set(candidate.seedId, seedFact);
    }
    if (seedFact === null) {
      // Deleted mid-sweep — skip the pair, never throw.
      return;
    }

    summary.judgmentsRun += 1;

    let rawJudgment: ConflictJudgment;
    try {
      rawJudgment = await this.deps.conflictJudge.judgeConflict({
        tenantId,
        factA: toConflictJudgeFact(seedFact),
        factB: toConflictJudgeFact(candidate.candidateFact),
      });
    } catch (error) {
      summary.judgeFailures += 1;
      onDegrade({ stage: "judge-call", tenantId, seedId: candidate.seedId, candidateId: candidate.candidateFact.id, error });
      return;
    }

    const validation = validateJudgment(rawJudgment, [seedFact.id, candidate.candidateFact.id]);
    if (!validation.valid) {
      summary.judgeFailures += 1;
      onDegrade({
        stage: "judgment-validation",
        tenantId,
        seedId: candidate.seedId,
        candidateId: candidate.candidateFact.id,
        error: new Error(validation.reason),
      });
      return;
    }

    const judgment = validation.judgment;

    if (judgment.disposition === "supersede") {
      summary.dispositionCounts.supersede += 1;
      const supersedingId = judgment.supersedingId as string; // guaranteed by validateJudgment
      const supersededId = supersedingId === seedFact.id ? candidate.candidateFact.id : seedFact.id;
      await this.deps.reconciliationSource.recordSupersession({
        tenantId,
        supersedingId,
        supersededId,
        reasoning: judgment.reasoning,
      });
      return;
    }

    if (judgment.disposition === "split_scope") {
      summary.dispositionCounts.split_scope += 1;
      await this.narrowEntries(tenantId, candidate, seedFact, judgment, summary, onDegrade);
      return;
    }

    // disposition === "unresolved"
    summary.dispositionCounts.unresolved += 1;
    await this.deps.reconciliationSource.flagConflict({
      tenantId,
      factAId: seedFact.id,
      factBId: candidate.candidateFact.id,
      reasoning: judgment.reasoning,
    });
  }

  /** `judgeAndDispatch`'s "split_scope" branch body, split out purely to
   * keep `judgeAndDispatch`'s own cognitive complexity within the project's
   * limit — no behavior change from the inline version. */
  private async narrowEntries(
    tenantId: string,
    candidate: ScoredCandidate,
    seedFact: FactWithContent,
    judgment: ConflictJudgment,
    summary: SweepSummary,
    onDegrade: (event: SweepDegradeEvent) => void,
  ): Promise<void> {
    const entries = judgment.scopeNarrowing ?? [];
    for (const entry of entries) {
      try {
        // peerFactId — the OTHER fact of this judged pair (domain/ports.ts's
        // ReconciliationSource.narrowFactScope comment): the pair is always
        // (seedFact.id, candidate.candidateFact.id), so whichever one isn't
        // entry.factId is the peer to log the fact_conflicts row against.
        const peerFactId = entry.factId === seedFact.id ? candidate.candidateFact.id : seedFact.id;
        await this.deps.reconciliationSource.narrowFactScope({
          tenantId,
          factId: entry.factId,
          peerFactId,
          newScopes: entry.newScopes,
          reasoning: judgment.reasoning,
        });
      } catch (error) {
        // Decision 4's narrow-only rule means this call can legitimately
        // reject a widening judgment from the LLM — that's an expected
        // outcome, not a bug, so it degrades exactly like any other
        // per-pair failure: count it, log it, keep going.
        summary.judgeFailures += 1;
        onDegrade({ stage: "narrow-scope", tenantId, seedId: candidate.seedId, candidateId: entry.factId, error });
      }
    }
  }
}
