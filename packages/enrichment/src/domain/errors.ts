// Thrown by the four Enricher ingest methods whose prompt bodies are
// deliberately deferred to Phase 5 (spec-indexing.md "Scope this phase" via
// docs/plans/plan-phase-1.md "5. enrichment/": freeze #1 fixes all five
// Enricher signatures now; Phase 5 fills extractPropositions/
// summarizeCluster/extractEntities/summarizeCommunity's bodies — additive,
// signatures unchanged). A distinct, named, greppable error — never a silent
// no-op or a fake success — so a caller invoking one of these before its
// layer ships gets an unambiguous failure instead of a wrong result.
export class NotImplementedUntilPhase5 extends Error {
  constructor(method: string) {
    super(`enrichment/: "${method}" is declared at freeze #1 but its implementation ships in Phase 5`);
    this.name = "NotImplementedUntilPhase5";
  }
}
