// BuildRaptorTree — Layer 3's batch job (plan-phase-5.md "Layer 3 — RAPTOR
// summaries"; spec-indexing.md "Layer 3 — RAPTOR hierarchical summaries").
// A background job, NOT part of the request-time ingestion path (unlike
// Layer 1/2, which run per-document inside IndexDocument) — it is wired at
// the composition root under its own loop/config namespace
// (spec-modules.md "Background work": no shared scheduler module), never
// invoked from ingest-pipeline.ts.
//
// NOT incremental per-document — it recomputes over the CURRENT corpus state
// every run, and is safe to re-run repeatedly (spec-indexing.md Goals): a
// cluster that failed to summarize this run is simply retried, in full, the
// next run (see buildOneSummary's per-cluster degrade below). "Safe to
// re-run repeatedly" means CONVERGES to the current corpus, not "only ever
// additive" — `execute()` clears the tenant's prior-run summaries (and their
// embeddings rows) via `RaptorStore.clearSummaries` before rebuilding, so a
// second run over an unchanged corpus reproduces the same tree instead of
// duplicating every previous run's output on top of it. `tenantID` is
// required and threaded throughout, never inferred (spec-indexing.md
// "Architecture position").
//
// Algorithm (spec-indexing.md Layer 3 steps 1-7), delegated to two injected
// ports so this class is pure orchestration, unit-testable against fakes
// (rule-testing rule 4):
//   1. Load all chunk embeddings (RaptorStore.loadChunkVectors) — level 0.
//   2-3. UMAP-reduce + GMM-soft-cluster (ClusterEngine.cluster) — the numeric
//      implementation lives entirely behind that port
//      (adapters/raptor/umap-gmm-cluster-engine.ts); this class never touches
//      UMAP/GMM math directly.
//   4. Per non-empty cluster: Enricher.summarizeCluster -> Embedder.embed ->
//      max-member-sensitivity -> RaptorStore.saveSummary (level 0).
//   5. (embedding is part of step 4 above — spec's step 5 folded in.)
//   6. Recurse: cluster the PRIOR level's summary embeddings
//      (RaptorStore.loadSummaryVectors) into the next level, same procedure.
//   7. Stop when a level's cluster count < 10 OR after 3 levels total
//      (levels 0, 1, 2) — whichever comes first. Both constants are
//      NORMATIVE (spec-indexing.md states them as the stopping condition
//      itself, not an "e.g." example value, unlike the GMM threshold/UMAP
//      n_neighbors tuning parameters that ARE left to the adapter's
//      judgment — see umap-gmm-cluster-engine.ts's own doc comment).

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";

import type { RaptorMember, SummaryWrite } from "../domain/dtos.js";
import { maxSensitivity } from "../domain/raptor-sensitivity.js";
import type { ClusterEngine, RaptorStore } from "../domain/ports.js";

export interface BuildRaptorTreeDeps {
  raptorStore: RaptorStore;
  clusterEngine: ClusterEngine;
  /** Ingest arm — `summarizeCluster` (Layer 3) only. */
  enricher: Enricher;
  embedder: Embedder;
  /** Called once per cluster whose summarize/embed/save call failed —
   * defaults to a `console.warn` (same convention as
   * pg-document-store.ts's unresolved-supersession warning). Overridable in
   * tests to assert on the degrade path instead of just its silent effect. */
  onClusterFailure?: (level: number, error: unknown) => void;
  /** Called once per run when chunks were withheld from clustering because
   * their document is policy-flagged (container indexing policy, Phase 3
   * observability). Defaults to a structured `console.log` (counts only). */
  onExcludedByPolicy?: (info: { tenantID: string; chunks: number }) => void;
}

export interface RaptorBuildResult {
  /** Every level this run actually built a summary for, in order (e.g.
   * `[0, 1]` — level 2 was never reached). Empty when the corpus had no
   * chunks to cluster at all. */
  levelsBuilt: number[];
  /** Total summaries persisted across every level this run (clusters whose
   * summarize/embed/save call failed are NOT counted — see buildOneSummary). */
  summariesCreated: number;
}

// spec-indexing.md Layer 3 step 7 — NORMATIVE stopping condition, not a
// tuning default (contrast with the GMM/UMAP parameters the adapter owns).
const MAX_LEVELS = 3; // levels 0, 1, 2
const MIN_CLUSTER_COUNT_TO_CONTINUE = 10;

function defaultOnExcludedByPolicy(info: { tenantID: string; chunks: number }): void {
  // eslint-disable-next-line no-console
  console.log("indexing: BuildRaptorTree excludedByPolicy", info);
}

function defaultOnClusterFailure(level: number, error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(`indexing/: BuildRaptorTree skipped a level-${level} cluster after a failure — will retry next run`, error);
}

export class BuildRaptorTree {
  constructor(private readonly deps: BuildRaptorTreeDeps) {}

  async execute(tenantID: string): Promise<RaptorBuildResult> {
    // Clear this tenant's PRIOR run's summaries (and their embeddings rows)
    // before rebuilding — spec-indexing.md Goals' "safe to re-run
    // repeatedly" means a repeated run converges to reflect the current
    // corpus exactly, not the current corpus's summaries piled on top of
    // every previous run's (RaptorStore.clearSummaries's own doc comment).
    // Unconditional, even if this run ends up building nothing (an emptied
    // corpus must also clear stale summaries, not merely skip adding more).
    await this.deps.raptorStore.clearSummaries(tenantID);

    await this.reportExcludedByPolicy(tenantID);

    const levelsBuilt: number[] = [];
    let summariesCreated = 0;

    for (let level = 0; level < MAX_LEVELS; level++) {
      const members =
        level === 0
          ? await this.deps.raptorStore.loadChunkVectors(tenantID)
          : await this.deps.raptorStore.loadSummaryVectors(tenantID, level - 1);

      if (members.length === 0) {
        // Empty corpus (level 0), or the prior level produced nothing to
        // recurse over — nothing further to build at any level.
        break;
      }

      const vectors = members.map((member) => member.embedding);
      const clusters = await this.deps.clusterEngine.cluster(vectors);

      if (clusters.length === 0) {
        break;
      }

      summariesCreated += await this.buildSummariesForClusters(tenantID, level, members, clusters);
      levelsBuilt.push(level);

      if (clusters.length < MIN_CLUSTER_COUNT_TO_CONTINUE) {
        break; // spec-indexing.md Layer 3 step 7
      }
    }

    return { levelsBuilt, summariesCreated };
  }

  /** Observability only — a failing count must never block the run (the
   * filter itself lives in `loadChunkVectors`, not here). */
  private async reportExcludedByPolicy(tenantID: string): Promise<void> {
    try {
      const chunks = await this.deps.raptorStore.countPolicyExcludedChunks(tenantID);
      if (chunks > 0) {
        (this.deps.onExcludedByPolicy ?? defaultOnExcludedByPolicy)({ tenantID, chunks });
      }
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn("indexing: BuildRaptorTree could not count policy-excluded chunks", error);
    }
  }

  /** Builds every non-empty cluster's summary at one level, returning how many were created. */
  private async buildSummariesForClusters(
    tenantID: string,
    level: number,
    members: RaptorMember[],
    clusters: number[][],
  ): Promise<number> {
    let created = 0;
    for (const memberIndices of clusters) {
      if (memberIndices.length === 0) {
        continue;
      }
      if (await this.buildOneSummary(tenantID, level, members, memberIndices)) {
        created++;
      }
    }
    return created;
  }

  /**
   * Summarizes ONE cluster and persists it. Degrades per-cluster on failure
   * (a failed/malformed `summarizeCluster`/`embed` call, or a `saveSummary`
   * write failure) — logs and skips, never aborts the rest of this level's
   * clusters or the whole run over one bad cluster. Safe because this whole
   * batch job is explicitly re-runnable: a skipped cluster this run is
   * retried, in full, the next scheduled run (spec-indexing.md Goals; this
   * is the same "layers/batch jobs degrade rather than fail outright"
   * invariant Layer 1/2's per-chunk degrade paths already follow — see
   * app/ingest-pipeline.ts). Returns whether a summary was actually created.
   */
  private async buildOneSummary(
    tenantID: string,
    level: number,
    members: RaptorMember[],
    memberIndices: number[],
  ): Promise<boolean> {
    const onClusterFailure = this.deps.onClusterFailure ?? defaultOnClusterFailure;

    try {
      const clusterMembers = memberIndices.map((index) => members[index]!);
      const texts = clusterMembers.map((member) => member.content);

      const content = await this.deps.enricher.summarizeCluster(texts, tenantID);
      const embedding = await this.deps.embedder.embed(content);
      const sensitivity = maxSensitivity(clusterMembers.map((member) => member.sensitivity));
      const chunkIds = [...new Set(clusterMembers.flatMap((member) => member.chunkIds))];

      const summaryWrite: SummaryWrite = {
        level,
        content,
        source: null,
        chunkIds,
        sensitivity,
        embedding,
        embeddingModel: this.deps.embedder.model,
      };

      await this.deps.raptorStore.saveSummary(tenantID, summaryWrite);
      return true;
    } catch (error) {
      onClusterFailure(level, error);
      return false;
    }
  }
}
